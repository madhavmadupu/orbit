//! Codex CLI: one `codex exec --json` process per turn, resumed by thread id.
//! It runs under the Codex login on this machine (a ChatGPT plan), or an API
//! key when one is set in Supergravity. `codex exec` is non-interactive, so it never
//! asks for approval: the mode picks its sandbox instead.

use serde_json::Value;

use super::{Mode, OneShotParser};
use crate::events::{tool_title, Event, PlanItem};

pub fn build_args(prompt: &str, model: Option<&str>, mode: Mode, resume: Option<&str>) -> Vec<String> {
    let mut a: Vec<String> = vec!["exec".into()];
    if resume.is_some() {
        a.push("resume".into());
    }
    a.push("--json".into());
    a.push("--skip-git-repo-check".into());
    match mode {
        Mode::Plan => {
            if resume.is_none() {
                a.extend(["--sandbox".into(), "read-only".into()]);
            }
        }
        Mode::Ask | Mode::AutoEdit => {
            if resume.is_none() {
                a.extend(["--sandbox".into(), "workspace-write".into()]);
            }
        }
        Mode::Autopilot => a.push("--dangerously-bypass-approvals-and-sandbox".into()),
    }
    if let Some(m) = model.filter(|m| !m.is_empty() && *m != "default") {
        a.extend(["--model".into(), m.to_string()]);
    }
    if let Some(r) = resume {
        a.push(r.to_string());
    }
    // `--` so a prompt that starts with a dash is not read as a flag.
    a.push("--".into());
    a.push(prompt.to_string());
    a
}

#[derive(Default)]
pub struct CodexParser {
    started: std::collections::HashSet<String>,
}

impl OneShotParser for CodexParser {
    fn parse_line(&mut self, line: &str) -> Vec<Event> {
        let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
            return vec![];
        };
        let mut out = Vec::new();
        match v.get("type").and_then(Value::as_str).unwrap_or("") {
            "thread.started" => {
                if let Some(id) = v.get("thread_id").and_then(Value::as_str) {
                    out.push(Event::SessionStarted { session_id: id.into(), model: None });
                }
            }
            "turn.completed" => {
                let u = v.get("usage");
                let tok = |k: &str| u.and_then(|u| u.get(k)).and_then(Value::as_u64);
                out.push(Event::TurnComplete {
                    is_error: false,
                    cost_usd: None,
                    duration_ms: None,
                    input_tokens: tok("input_tokens"),
                    output_tokens: tok("output_tokens"),
                });
            }
            "turn.failed" => {
                let msg = v
                    .pointer("/error/message")
                    .and_then(Value::as_str)
                    .unwrap_or("The turn failed.")
                    .to_string();
                out.push(Event::Error { message: msg });
                out.push(Event::TurnComplete {
                    is_error: true,
                    cost_usd: None,
                    duration_ms: None,
                    input_tokens: None,
                    output_tokens: None,
                });
            }
            "error" => {
                let msg = v.get("message").and_then(Value::as_str).unwrap_or("Codex reported an error.");
                out.push(Event::Error { message: msg.to_string() });
            }
            t @ ("item.started" | "item.updated" | "item.completed") => {
                let item = &v["item"];
                self.item(t, item, &mut out);
            }
            _ => {}
        }
        out
    }
}

impl CodexParser {
    fn item(&mut self, phase: &str, item: &Value, out: &mut Vec<Event>) {
        let id = item.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let ty = item
            .get("type")
            .or_else(|| item.get("item_type"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let s = |k: &str| item.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        let done = phase == "item.completed";
        match ty {
            "agent_message" | "assistant_message" if done => {
                let t = s("text");
                if !t.trim().is_empty() {
                    out.push(Event::AssistantText { text: t });
                }
            }
            "reasoning" if done => {
                let t = s("text");
                if !t.trim().is_empty() {
                    out.push(Event::Thinking { text: t });
                }
            }
            "command_execution" => {
                let input = serde_json::json!({ "command": s("command") });
                self.call_once(&id, "shell", input, out);
                if done {
                    let failed = item.get("exit_code").and_then(Value::as_i64).is_some_and(|c| c != 0)
                        || s("status") == "failed";
                    out.push(Event::ToolResult { id, output: s("aggregated_output"), is_error: failed });
                }
            }
            "file_change" => {
                let changes = item.get("changes").and_then(Value::as_array).cloned().unwrap_or_default();
                let input = serde_json::json!({ "changes": changes });
                self.call_once(&id, "apply_patch", input, out);
                if done {
                    let failed = s("status") == "failed";
                    let mut summary = Vec::new();
                    for c in &changes {
                        let path = c.get("path").and_then(Value::as_str).unwrap_or("").to_string();
                        let kind = c.get("kind").and_then(Value::as_str).unwrap_or("update").to_string();
                        summary.push(format!("{kind} {path}"));
                        if !failed {
                            out.push(Event::FileChanged { path, change: kind });
                        }
                    }
                    out.push(Event::ToolResult { id, output: summary.join("\n"), is_error: failed });
                }
            }
            "mcp_tool_call" => {
                let name = format!("{}.{}", s("server"), s("tool"));
                let input = item.get("arguments").cloned().unwrap_or(Value::Null);
                self.call_once(&id, &name, input, out);
                if done {
                    let failed = s("status") == "failed";
                    let output = item
                        .get("result")
                        .map(|r| r.to_string())
                        .or_else(|| item.pointer("/error/message").and_then(Value::as_str).map(str::to_string))
                        .unwrap_or_default();
                    out.push(Event::ToolResult { id, output, is_error: failed });
                }
            }
            "web_search" => {
                let input = serde_json::json!({ "query": s("query") });
                self.call_once(&id, "web_search", input, out);
                if done {
                    out.push(Event::ToolResult { id, output: String::new(), is_error: false });
                }
            }
            "todo_list" => {
                let items = item
                    .get("items")
                    .and_then(Value::as_array)
                    .map(|a| {
                        a.iter()
                            .map(|i| PlanItem {
                                text: i.get("text").and_then(Value::as_str).unwrap_or("").to_string(),
                                status: if i.get("completed").and_then(Value::as_bool).unwrap_or(false) {
                                    "completed".into()
                                } else {
                                    "pending".into()
                                },
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                out.push(Event::Plan { items });
            }
            "error" if done => out.push(Event::Error { message: s("message") }),
            _ => {}
        }
    }

    fn call_once(&mut self, id: &str, name: &str, input: Value, out: &mut Vec<Event>) {
        if self.started.insert(id.to_string()) {
            out.push(Event::ToolCall {
                id: id.to_string(),
                name: name.to_string(),
                title: tool_title(name, &input),
                input,
            });
        }
    }
}
