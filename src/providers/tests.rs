//! Parser and argument tests against recorded-format fixtures.

use super::claude::{build_args, ClaudeParser, Parsed, SpawnOptions};
use super::codex::{self, CodexParser};
use super::gemini::{self, GeminiParser};
use super::{Mode, OneShotParser};
use crate::config::ProviderSettings;
use crate::events::{Event, PlanItem};

fn claude_events() -> Vec<Parsed> {
    let mut p = ClaudeParser::default();
    include_str!("../../tests/fixtures/claude.jsonl").lines().flat_map(|l| p.parse_line(l)).collect()
}

fn kinds(evs: &[Event]) -> Vec<String> {
    evs.iter()
        .map(|e| serde_json::to_value(e).unwrap()["kind"].as_str().unwrap().to_string())
        .collect()
}

#[test]
fn claude_stream_is_translated() {
    let out = claude_events();
    let evs: Vec<Event> = out
        .iter()
        .filter_map(|p| match p {
            Parsed::Event(e) => Some(e.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(
        kinds(&evs),
        vec![
            "session_started", "text_delta", "assistant_text", "tool_call", "rate_limit", "rate_limit",
            "tool_result", "tool_call", "plan", "tool_call", "file_changed", "tool_result", "turn_complete"
        ]
    );
    assert_eq!(evs[0], Event::SessionStarted { session_id: "s-1".into(), model: Some("claude-haiku-5-5".into()) });
    match &evs[3] {
        Event::ToolCall { name, title, .. } => {
            assert_eq!(name, "Bash");
            assert_eq!(title, "ls -la");
        }
        e => panic!("unexpected {e:?}"),
    }
    assert_eq!(
        evs[8],
        Event::Plan {
            items: vec![
                PlanItem { text: "Edit a.txt".into(), status: "completed".into() },
                PlanItem { text: "Run tests".into(), status: "in_progress".into() },
            ]
        }
    );
    assert_eq!(evs[10], Event::FileChanged { path: "/w/a.txt".into(), change: "edit".into() });
    match &evs[11] {
        Event::ToolResult { output, .. } => assert_eq!(output, "The file /w/a.txt has been updated."),
        e => panic!("unexpected {e:?}"),
    }
    match &evs[12] {
        Event::TurnComplete { is_error, cost_usd, input_tokens, output_tokens, .. } => {
            assert!(!is_error);
            assert_eq!(*cost_usd, Some(0.0031));
            assert_eq!(*input_tokens, Some(1004));
            assert_eq!(*output_tokens, Some(169));
        }
        e => panic!("unexpected {e:?}"),
    }
    // Sub-agent text is skipped.
    assert!(!evs.iter().any(|e| matches!(e, Event::AssistantText { text } if text.contains("sub-agent"))));
}

#[test]
fn claude_permission_request_is_surfaced() {
    let out = claude_events();
    let req = out.iter().find_map(|p| match p {
        Parsed::CanUseTool { request_id, tool_name, input, description } => {
            Some((request_id.clone(), tool_name.clone(), input.clone(), description.clone()))
        }
        _ => None,
    });
    let (id, tool, input, desc) = req.expect("can_use_tool parsed");
    assert_eq!(id, "r-1");
    assert_eq!(tool, "Bash");
    assert_eq!(input["command"], "ls -la");
    assert_eq!(desc, "List files");
}

#[test]
fn claude_error_result_reports_error() {
    let mut p = ClaudeParser::default();
    let out = p.parse_line(r#"{"type":"result","subtype":"error_during_execution","is_error":true,"errors":["boom"]}"#);
    assert!(matches!(&out[0], Parsed::Event(Event::Error { message }) if message.contains("boom")));
    assert!(matches!(&out[1], Parsed::Event(Event::TurnComplete { is_error: true, .. })));
}

#[test]
fn claude_args_follow_mode_model_and_resume() {
    let s = ProviderSettings::default();
    let p = std::path::Path::new("/bin/claude");
    let a = build_args(&SpawnOptions { binary: p, settings: &s, cwd: p, model: Some("opus"), mode: Mode::Ask, resume: Some("abc") });
    let j = a.join(" ");
    assert!(j.contains("--input-format stream-json"));
    assert!(j.contains("--permission-prompt-tool stdio"));
    assert!(j.contains("--permission-mode default"));
    assert!(j.contains("--model opus"));
    assert!(j.contains("--resume abc"));
    let a = build_args(&SpawnOptions { binary: p, settings: &s, cwd: p, model: Some("default"), mode: Mode::Autopilot, resume: None });
    let j = a.join(" ");
    assert!(j.contains("--permission-mode bypassPermissions"));
    assert!(!j.contains("--model"));
    assert!(!j.contains("--resume"));
}

#[test]
fn codex_stream_is_translated() {
    let mut p = CodexParser::default();
    let evs: Vec<Event> = include_str!("../../tests/fixtures/codex.jsonl").lines().flat_map(|l| p.parse_line(l)).collect();
    assert_eq!(
        kinds(&evs),
        vec![
            "session_started", "thinking", "tool_call", "tool_result", "plan", "tool_call", "file_changed",
            "file_changed", "tool_result", "tool_call", "tool_result", "assistant_text", "turn_complete"
        ]
    );
    assert!(matches!(&evs[0], Event::SessionStarted { session_id, .. } if session_id.starts_with("0199a213")));
    assert!(matches!(&evs[3], Event::ToolResult { is_error: false, output, .. } if output.contains("README.md")));
    assert!(matches!(&evs[6], Event::FileChanged { path, change } if path == "src/lib.rs" && change == "update"));
    assert!(matches!(&evs[10], Event::ToolResult { is_error: true, .. }));
    assert!(matches!(&evs[12], Event::TurnComplete { output_tokens: Some(122), .. }));
}

#[test]
fn codex_args() {
    let a = codex::build_args("-do it", Some("gpt-5"), Mode::AutoEdit, None).join(" ");
    assert_eq!(a, "exec --json --skip-git-repo-check --sandbox workspace-write --model gpt-5 -- -do it");
    let a = codex::build_args("next", None, Mode::Plan, Some("T1")).join(" ");
    assert_eq!(a, "exec resume --json --skip-git-repo-check T1 -- next");
}

#[test]
fn gemini_stream_is_translated() {
    let mut p = GeminiParser::default();
    let evs: Vec<Event> = include_str!("../../tests/fixtures/gemini.jsonl").lines().flat_map(|l| p.parse_line(l)).collect();
    assert_eq!(
        kinds(&evs),
        vec![
            "session_started", "text_delta", "text_delta", "assistant_text", "tool_call", "file_changed",
            "tool_result", "tool_call", "tool_result", "text_delta", "assistant_text", "turn_complete"
        ]
    );
    assert_eq!(evs[3], Event::AssistantText { text: "I'll edit the file.".into() });
    assert!(matches!(&evs[8], Event::ToolResult { is_error: true, output, .. } if output == "denied by policy"));
    assert!(matches!(&evs[11], Event::TurnComplete { is_error: false, input_tokens: Some(250), .. }));
}

#[test]
fn gemini_args() {
    let a = gemini::build_args("hi", None, Mode::Autopilot, "S", false).join(" ");
    assert_eq!(a, "--output-format stream-json --skip-trust --approval-mode yolo --session-id S --prompt=hi");
    let a = gemini::build_args("hi", Some("gemini-2.5-pro"), Mode::Plan, "S", true).join(" ");
    assert!(a.contains("--approval-mode plan --model gemini-2.5-pro --resume S"));
}

#[test]
fn subscription_mode_strips_api_keys() {
    use crate::config::CredentialSource;
    let s = ProviderSettings { source: CredentialSource::Subscription, api_key: Some("k".into()), ..Default::default() };
    let cmd = super::base_command(super::ProviderKind::Claude, std::path::Path::new("claude"), &s, std::path::Path::new("."));
    let envs: Vec<_> = cmd.as_std().get_envs().map(|(k, v)| (k.to_string_lossy().to_string(), v.is_some())).collect();
    assert!(envs.contains(&("ANTHROPIC_API_KEY".into(), false)), "key removed: {envs:?}");
    let s = ProviderSettings { source: CredentialSource::ApiKey, api_key: Some("k".into()), ..Default::default() };
    let cmd = super::base_command(super::ProviderKind::Codex, std::path::Path::new("codex"), &s, std::path::Path::new("."));
    let envs: Vec<_> = cmd.as_std().get_envs().map(|(k, v)| (k.to_string_lossy().to_string(), v.map(|v| v.to_string_lossy().to_string()))).collect();
    assert!(envs.contains(&("CODEX_API_KEY".into(), Some("k".into()))));
}
