//! Gemini CLI: one `gemini -p ... --output-format stream-json` process per
//! turn, resumed by session id. It runs under the Google login of Gemini CLI
//! on this machine, or a Gemini API key when one is set in Supergravity.

use serde_json::Value;

use super::{Mode, OneShotParser};
use crate::events::{tool_title, Event};

pub fn build_args(prompt: &str, model: Option<&str>, mode: Mode, session: &str, resume: bool) -> Vec<String> {
    let mut a: Vec<String> = vec![
        "--output-format".into(),
        "stream-json".into(),
        "--skip-trust".into(),
        "--approval-mode".into(),
        match mode {
            Mode::Plan => "plan",
            // Headless Gemini cannot ask, so tools that need approval are refused.
            Mode::Ask => "default",
            Mode::AutoEdit => "auto_edit",
            Mode::Autopilot => "yolo",
        }
        .into(),
    ];
    if let Some(m) = model.filter(|m| !m.is_empty() && *m != "default") {
        a.extend(["--model".into(), m.to_string()]);
    }
    if resume {
        a.extend(["--resume".into(), session.to_string()]);
    } else {
        a.extend(["--session-id".into(), session.to_string()]);
    }
    // `--prompt=` keeps a prompt that starts with a dash from being read as a flag.
    a.push(format!("--prompt={prompt}"));
    a
}

#[derive(Default)]
pub struct GeminiParser {
    text: String,
    /// tool id -> file path for writes.
    edits: std::collections::HashMap<String, String>,
}

impl GeminiParser {
    fn flush(&mut self, out: &mut Vec<Event>) {
        if !self.text.trim().is_empty() {
            out.push(Event::AssistantText { text: std::mem::take(&mut self.text) });
        }
        self.text.clear();
    }
}

impl OneShotParser for GeminiParser {
    fn parse_line(&mut self, line: &str) -> Vec<Event> {
        let Ok(v) = serde_json::from_str::<Value>(line.trim()) else {
            return vec![];
        };
        let mut out = Vec::new();
        let s = |k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
        match v.get("type").and_then(Value::as_str).unwrap_or("") {
            "init" => out.push(Event::SessionStarted {
                session_id: s("session_id"),
                model: v.get("model").and_then(Value::as_str).map(str::to_string),
            }),
            "message" if s("role") == "assistant" => {
                let t = s("content");
                if v.get("delta").and_then(Value::as_bool).unwrap_or(false) {
                    self.text.push_str(&t);
                    out.push(Event::TextDelta { text: t });
                } else {
                    self.flush(&mut out);
                    if !t.trim().is_empty() {
                        out.push(Event::AssistantText { text: t });
                    }
                }
            }
            "tool_use" => {
                self.flush(&mut out);
                let name = s("tool_name");
                let id = s("tool_id");
                let input = v.get("parameters").cloned().unwrap_or(Value::Null);
                if matches!(name.as_str(), "write_file" | "replace" | "edit") {
                    if let Some(p) = input.get("file_path").and_then(Value::as_str) {
                        self.edits.insert(id.clone(), p.to_string());
                    }
                }
                out.push(Event::ToolCall { title: tool_title(&name, &input), id, name, input });
            }
            "tool_result" => {
                let id = s("tool_id");
                let is_error = s("status") == "error";
                let output = if is_error {
                    v.pointer("/error/message").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| s("output"))
                } else {
                    s("output")
                };
                if let Some(p) = self.edits.remove(&id) {
                    if !is_error {
                        out.push(Event::FileChanged { path: p, change: "edit".into() });
                    }
                }
                out.push(Event::ToolResult { id, output, is_error });
            }
            "error" => {
                self.flush(&mut out);
                out.push(Event::Error { message: s("message") });
            }
            "result" => {
                self.flush(&mut out);
                let is_error = s("status") == "error";
                if is_error {
                    let m = v
                        .pointer("/error/message")
                        .and_then(Value::as_str)
                        .unwrap_or("The turn ended with an error.");
                    out.push(Event::Error { message: m.to_string() });
                }
                let stats = v.get("stats");
                let n = |k: &str| stats.and_then(|s| s.get(k)).and_then(Value::as_u64);
                out.push(Event::TurnComplete {
                    is_error,
                    cost_usd: None,
                    duration_ms: n("duration_ms"),
                    input_tokens: n("input_tokens"),
                    output_tokens: n("output_tokens"),
                });
            }
            _ => {}
        }
        out
    }
}
