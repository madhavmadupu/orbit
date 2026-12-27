//! Claude Code, driven through its stream-JSON protocol.
//!
//! One `claude -p --input-format stream-json --output-format stream-json`
//! process stays alive per conversation. Messages go in on stdin; events come
//! out on stdout. With `--permission-prompt-tool stdio` Claude Code asks Supergravity
//! (as a `can_use_tool` control request) before it runs a tool, which is how
//! the Allow / Deny buttons in the UI work. The process uses the Claude Code
//! login on this machine, so a Claude Pro or Max plan pays for it.

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};

use anyhow::{Context, Result};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

use super::{base_command, Mode, ProviderKind};
use crate::config::ProviderSettings;
use crate::events::{tool_title, Event, PlanItem};

/// What the session reports back to the conversation.
#[derive(Debug)]
pub enum SessionOut {
    Event(Event),
    /// The process ended. `stderr` holds its last lines.
    Exited { code: Option<i32>, stderr: String },
}

/// One parsed stdout line.
#[derive(Debug, PartialEq)]
pub enum Parsed {
    Event(Event),
    CanUseTool {
        request_id: String,
        tool_name: String,
        input: Value,
        description: String,
    },
}

/// Turns Claude Code's stream-JSON lines into Supergravity events.
#[derive(Default)]
pub struct ClaudeParser {
    /// tool_use id -> path, for edits whose result is still pending.
    pending_edits: HashMap<String, String>,
}

impl ClaudeParser {
    pub fn parse_line(&mut self, line: &str) -> Vec<Parsed> {
        let line = line.trim();
        if line.is_empty() {
            return vec![];
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            return vec![];
        };
        self.parse_value(&v)
    }

    pub fn parse_value(&mut self, v: &Value) -> Vec<Parsed> {
        let mut out = Vec::new();
        let ty = v.get("type").and_then(Value::as_str).unwrap_or("");
        // Messages from sub-agents carry the id of the Task call that started
        // them. Their result reaches the main thread anyway, so skip them.
        let from_subagent = v.get("parent_tool_use_id").is_some_and(|p| !p.is_null());
        match ty {
            "system" => {
                if v.get("subtype").and_then(Value::as_str) == Some("init") {
                    if let Some(id) = v.get("session_id").and_then(Value::as_str) {
                        out.push(Parsed::Event(Event::SessionStarted {
                            session_id: id.to_string(),
                            model: v.get("model").and_then(Value::as_str).map(str::to_string),
                        }));
                    }
                }
            }
            "stream_event" if !from_subagent => {
                let ev = &v["event"];
                if ev.get("type").and_then(Value::as_str) == Some("content_block_delta")
                    && ev.pointer("/delta/type").and_then(Value::as_str) == Some("text_delta")
                {
                    if let Some(t) = ev.pointer("/delta/text").and_then(Value::as_str) {
                        out.push(Parsed::Event(Event::TextDelta { text: t.to_string() }));
                    }
                }
            }
            "assistant" if !from_subagent => {
                let blocks = v.pointer("/message/content").and_then(Value::as_array);
                for b in blocks.into_iter().flatten() {
                    match b.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            let t = b.get("text").and_then(Value::as_str).unwrap_or("");
                            if !t.trim().is_empty() {
                                out.push(Parsed::Event(Event::AssistantText { text: t.to_string() }));
                            }
                        }
                        Some("thinking") => {
                            let t = b.get("thinking").and_then(Value::as_str).unwrap_or("");
                            if !t.trim().is_empty() {
                                out.push(Parsed::Event(Event::Thinking { text: t.to_string() }));
                            }
                        }
                        Some("tool_use") => {
                            let id = b.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                            let name = b.get("name").and_then(Value::as_str).unwrap_or("tool").to_string();
                            let input = b.get("input").cloned().unwrap_or(Value::Null);
                            if matches!(name.as_str(), "Write" | "Edit" | "MultiEdit" | "NotebookEdit") {
                                if let Some(p) = input
                                    .get("file_path")
                                    .or_else(|| input.get("notebook_path"))
                                    .and_then(Value::as_str)
                                {
                                    self.pending_edits.insert(id.clone(), p.to_string());
                                }
                            }
                            if name == "TodoWrite" {
                                if let Some(items) = todo_items(&input) {
                                    out.push(Parsed::Event(Event::Plan { items }));
                                }
                            }
                            out.push(Parsed::Event(Event::ToolCall {
                                title: tool_title(&name, &input),
                                id,
                                name,
                                input,
                            }));
                        }
                        _ => {}
                    }
                }
            }
            "user" if !from_subagent => {
                let blocks = v.pointer("/message/content").and_then(Value::as_array);
                for b in blocks.into_iter().flatten() {
                    if b.get("type").and_then(Value::as_str) != Some("tool_result") {
                        continue;
                    }
                    let id = b.get("tool_use_id").and_then(Value::as_str).unwrap_or("").to_string();
                    let is_error = b.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                    let output = content_text(b.get("content"));
                    if let Some(path) = self.pending_edits.remove(&id) {
                        if !is_error {
                            out.push(Parsed::Event(Event::FileChanged {
                                path,
                                change: "edit".into(),
                            }));
                        }
                    }
                    out.push(Parsed::Event(Event::ToolResult { id, output, is_error }));
                }
            }
            "rate_limit_event" => {
                if let Some(wins) = v.pointer("/rate_limit_info/unifiedWindows").and_then(Value::as_object) {
                    for (name, w) in wins {
                        out.push(Parsed::Event(Event::RateLimit {
                            window: name.clone(),
                            utilization: w.get("utilization").and_then(Value::as_f64),
                            resets_at: w.get("resetsAt").and_then(Value::as_i64),
                            status: w.get("status").and_then(Value::as_str).unwrap_or("").to_string(),
                        }));
                    }
                }
            }
            "result" => {
                let is_error = v.get("is_error").and_then(Value::as_bool).unwrap_or(false)
                    || v.get("subtype").and_then(Value::as_str).is_some_and(|s| s.starts_with("error"));
                if is_error {
                    let msg = v
                        .get("result")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .or_else(|| v.get("errors").map(|e| e.to_string()))
                        .unwrap_or_else(|| "The turn ended with an error.".into());
                    out.push(Parsed::Event(Event::Error { message: msg }));
                }
                let usage = v.get("usage");
                let tok = |k: &str| usage.and_then(|u| u.get(k)).and_then(Value::as_u64);
                let input_tokens = match (
                    tok("input_tokens"),
                    tok("cache_read_input_tokens"),
                    tok("cache_creation_input_tokens"),
                ) {
                    (None, None, None) => None,
                    (a, b, c) => Some(a.unwrap_or(0) + b.unwrap_or(0) + c.unwrap_or(0)),
                };
                out.push(Parsed::Event(Event::TurnComplete {
                    is_error,
                    cost_usd: v.get("total_cost_usd").and_then(Value::as_f64),
                    duration_ms: v.get("duration_ms").and_then(Value::as_u64),
                    input_tokens,
                    output_tokens: tok("output_tokens"),
                }));
            }
            "control_request" => {
                let req = &v["request"];
                if req.get("subtype").and_then(Value::as_str) == Some("can_use_tool") {
                    let tool_name = req.get("tool_name").and_then(Value::as_str).unwrap_or("tool").to_string();
                    let input = req.get("input").cloned().unwrap_or(Value::Null);
                    let description = req
                        .get("description")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                        .unwrap_or_else(|| tool_title(&tool_name, &input));
                    out.push(Parsed::CanUseTool {
                        request_id: v.get("request_id").and_then(Value::as_str).unwrap_or("").to_string(),
                        tool_name,
                        input,
                        description,
                    });
                }
            }
            _ => {}
        }
        out
    }
}

fn todo_items(input: &Value) -> Option<Vec<PlanItem>> {
    let todos = input.get("todos")?.as_array()?;
    Some(
        todos
            .iter()
            .map(|t| PlanItem {
                text: t
                    .get("content")
                    .or_else(|| t.get("activeForm"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                status: t.get("status").and_then(Value::as_str).unwrap_or("pending").to_string(),
            })
            .collect(),
    )
}

/// tool_result content is either a string or a list of content blocks.
fn content_text(c: Option<&Value>) -> String {
    match c {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|i| match i.get("type").and_then(Value::as_str) {
                Some("text") => i.get("text").and_then(Value::as_str).map(str::to_string),
                Some("image") => Some("[image]".to_string()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

pub struct SpawnOptions<'a> {
    pub binary: &'a Path,
    pub settings: &'a ProviderSettings,
    pub cwd: &'a Path,
    pub model: Option<&'a str>,
    pub mode: Mode,
    pub resume: Option<&'a str>,
}

pub fn build_args(o: &SpawnOptions<'_>) -> Vec<String> {
    let mut a: Vec<String> = [
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompt-tool",
        "stdio",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let mode = match o.mode {
        Mode::Plan => "plan",
        Mode::Ask => "default",
        Mode::AutoEdit => "acceptEdits",
        Mode::Autopilot => "bypassPermissions",
    };
    a.push("--permission-mode".into());
    a.push(mode.into());
    if o.mode == Mode::Autopilot {
        a.push("--allow-dangerously-skip-permissions".into());
    }
    if let Some(m) = o.model.filter(|m| !m.is_empty() && *m != "default") {
        a.push("--model".into());
        a.push(m.to_string());
    }
    if let Some(r) = o.resume {
        a.push("--resume".into());
        a.push(r.to_string());
    }
    a.push("--append-system-prompt".into());
    a.push(
        "You are running inside Supergravity, a desktop agent manager. The person reads your replies \
         as Markdown and approves tool calls through buttons; there is no terminal prompt."
            .into(),
    );
    a
}

/// A live Claude Code process.
pub struct ClaudeSession {
    stdin_tx: mpsc::UnboundedSender<String>,
    /// request_id -> tool input, needed to answer `can_use_tool`.
    pending: Arc<Mutex<HashMap<String, Value>>>,
    kill_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

impl ClaudeSession {
    pub fn spawn(o: SpawnOptions<'_>, out: mpsc::UnboundedSender<SessionOut>) -> Result<ClaudeSession> {
        let mut cmd = base_command(ProviderKind::Claude, o.binary, o.settings, o.cwd);
        cmd.args(build_args(&o));
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd
            .spawn()
            .with_context(|| format!("starting {}", o.binary.display()))?;
        let mut stdin = child.stdin.take().context("no stdin")?;
        let stdout = child.stdout.take().context("no stdout")?;
        let mut stderr = child.stderr.take().context("no stderr")?;

        let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            while let Some(line) = stdin_rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err()
                    || stdin.write_all(b"\n").await.is_err()
                    || stdin.flush().await.is_err()
                {
                    break;
                }
            }
        });

        let stderr_buf = Arc::new(Mutex::new(String::new()));
        let sb = stderr_buf.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; 4096];
            while let Ok(n) = stderr.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let mut s = sb.lock().unwrap();
                s.push_str(&String::from_utf8_lossy(&buf[..n]));
                if s.len() > 8000 {
                    let cut = s.len() - 8000;
                    let cut = (cut..s.len()).find(|i| s.is_char_boundary(*i)).unwrap_or(s.len());
                    s.drain(..cut);
                }
            }
        });

        let pending: Arc<Mutex<HashMap<String, Value>>> = Arc::default();
        let pend = pending.clone();
        let (kill_tx, kill_rx) = tokio::sync::oneshot::channel::<()>();
        tokio::spawn(async move {
            let mut parser = ClaudeParser::default();
            let mut lines = BufReader::new(stdout).lines();
            let mut kill_rx = kill_rx;
            loop {
                tokio::select! {
                    line = lines.next_line() => {
                        match line {
                            Ok(Some(l)) => {
                                for p in parser.parse_line(&l) {
                                    match p {
                                        Parsed::Event(e) => { let _ = out.send(SessionOut::Event(e)); }
                                        Parsed::CanUseTool { request_id, tool_name, input, description } => {
                                            pend.lock().unwrap().insert(request_id.clone(), input.clone());
                                            let _ = out.send(SessionOut::Event(Event::PermissionRequest {
                                                request_id, tool_name, input, description,
                                            }));
                                        }
                                    }
                                }
                            }
                            _ => break,
                        }
                    }
                    _ = &mut kill_rx => {
                        let _ = child.start_kill();
                        break;
                    }
                }
            }
            let code = child.wait().await.ok().and_then(|s| s.code());
            // Give the stderr reader a moment to drain.
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            let stderr = stderr_buf.lock().unwrap().clone();
            let _ = out.send(SessionOut::Exited { code, stderr });
        });

        let s = ClaudeSession {
            stdin_tx,
            pending,
            kill_tx: Some(kill_tx),
        };
        s.write(json!({
            "type": "control_request",
            "request_id": format!("init-{}", uuid::Uuid::new_v4()),
            "request": { "subtype": "initialize" }
        }));
        Ok(s)
    }

    fn write(&self, v: Value) {
        let _ = self.stdin_tx.send(v.to_string());
    }

    pub fn send_user(&self, text: &str) {
        self.write(json!({
            "type": "user",
            "message": { "role": "user", "content": text },
            "parent_tool_use_id": null,
            "session_id": ""
        }));
    }

    pub fn respond(&self, request_id: &str, allow: bool, message: Option<&str>) -> bool {
        let Some(input) = self.pending.lock().unwrap().remove(request_id) else {
            return false;
        };
        let response = if allow {
            json!({ "behavior": "allow", "updatedInput": input })
        } else {
            json!({
                "behavior": "deny",
                "message": message.unwrap_or("The person declined this action in Supergravity.")
            })
        };
        self.write(json!({
            "type": "control_response",
            "response": { "subtype": "success", "request_id": request_id, "response": response }
        }));
        true
    }

    pub fn pending_ids(&self) -> Vec<String> {
        self.pending.lock().unwrap().keys().cloned().collect()
    }

    pub fn interrupt(&self) {
        self.write(json!({
            "type": "control_request",
            "request_id": format!("int-{}", uuid::Uuid::new_v4()),
            "request": { "subtype": "interrupt" }
        }));
    }

    pub fn kill(&mut self) {
        if let Some(tx) = self.kill_tx.take() {
            let _ = tx.send(());
        }
    }
}

impl Drop for ClaudeSession {
    fn drop(&mut self) {
        self.kill();
    }
}
