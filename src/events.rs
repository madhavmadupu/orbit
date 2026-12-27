//! The one event model every provider is translated into.
//!
//! Claude Code, Codex and Gemini CLI each print their own JSON stream. The
//! provider modules turn those streams into these events, so the store, the
//! server and the UI only ever deal with one shape.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PlanItem {
    pub text: String,
    /// "pending" | "in_progress" | "completed"
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Event {
    /// A message the person sent.
    UserMessage { text: String },
    /// The CLI reported its session (used to resume later).
    SessionStarted {
        session_id: String,
        #[serde(default)]
        model: Option<String>,
    },
    /// Streaming text. Broadcast live, never stored.
    TextDelta { text: String },
    /// A finished block of assistant text (Markdown).
    AssistantText { text: String },
    /// Reasoning or a summary of it.
    Thinking { text: String },
    ToolCall {
        id: String,
        name: String,
        input: Value,
        /// One line for the collapsed card, e.g. the command or the file path.
        title: String,
    },
    ToolResult {
        id: String,
        output: String,
        is_error: bool,
    },
    /// The agent wants to run a tool and is waiting for a decision.
    PermissionRequest {
        request_id: String,
        tool_name: String,
        input: Value,
        description: String,
    },
    PermissionResolved {
        request_id: String,
        allow: bool,
        #[serde(default)]
        auto: bool,
    },
    /// The agent's task list (Claude's TodoWrite, Codex's todo_list).
    Plan { items: Vec<PlanItem> },
    /// A file the agent created or edited.
    FileChanged { path: String, change: String },
    /// Subscription usage windows as reported by the CLI.
    RateLimit {
        window: String,
        utilization: Option<f64>,
        resets_at: Option<i64>,
        status: String,
    },
    TurnComplete {
        is_error: bool,
        #[serde(default)]
        cost_usd: Option<f64>,
        #[serde(default)]
        duration_ms: Option<u64>,
        #[serde(default)]
        input_tokens: Option<u64>,
        #[serde(default)]
        output_tokens: Option<u64>,
    },
    Error { message: String },
    /// Lifecycle notes from Supergravity itself (process started, interrupted ...).
    Notice { text: String },
}

impl Event {
    /// Deltas are live-only; everything else is written to disk.
    pub fn is_persistent(&self) -> bool {
        !matches!(self, Event::TextDelta { .. })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Envelope {
    /// 0 for live-only events.
    pub seq: u64,
    /// Unix milliseconds.
    pub ts: i64,
    #[serde(flatten)]
    pub event: Event,
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Short, single-line summary of a tool call for collapsed cards.
pub fn tool_title(name: &str, input: &Value) -> String {
    let s = |k: &str| input.get(k).and_then(Value::as_str).map(str::to_string);
    let t = match name {
        "Bash" | "shell" | "run_shell_command" => s("command"),
        "Read" | "Write" | "Edit" | "MultiEdit" | "NotebookEdit" | "read_file" | "write_file"
        | "replace" => s("file_path").or_else(|| s("path")).or_else(|| s("notebook_path")),
        "Glob" | "Grep" | "glob" | "search_file_content" | "grep" => s("pattern"),
        "WebFetch" | "web_fetch" => s("url").or_else(|| s("prompt")),
        "WebSearch" | "web_search" | "google_web_search" => s("query"),
        "Task" | "Agent" => s("description"),
        "TodoWrite" | "write_todos" => Some("Update plan".into()),
        "list_directory" | "LS" => s("path").or_else(|| s("dir_path")),
        _ => None,
    };
    let t = t.unwrap_or_else(|| {
        let raw = input.to_string();
        if raw == "{}" || raw == "null" {
            String::new()
        } else {
            raw
        }
    });
    let first = t.lines().next().unwrap_or("").to_string();
    truncate(&first, 160)
}

pub fn truncate(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let mut out: String = s.chars().take(max).collect();
        out.push('…');
        out
    }
}
