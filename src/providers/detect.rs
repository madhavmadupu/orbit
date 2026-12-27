//! Finds which agent CLIs are installed and whether they are signed in.
//!
//! Detection asks each CLI itself where it can (`claude auth status`,
//! `codex login status`) and otherwise only checks that a login file exists.
//! It never reads a token's value.

use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

use super::{base_command, find_binary, ProviderKind};
use crate::config::{CredentialSource, Settings};

#[derive(Debug, Clone, Serialize)]
pub struct ProviderStatus {
    pub kind: ProviderKind,
    pub label: &'static str,
    pub installed: bool,
    pub binary: Option<String>,
    pub version: Option<String>,
    /// Signed in with the CLI's own login.
    pub logged_in: bool,
    /// e.g. "Claude subscription (OAuth)", "ChatGPT", "Google account".
    pub auth_method: Option<String>,
    pub account: Option<String>,
    pub source: CredentialSource,
    pub has_api_key: bool,
    /// Whether a run would have credentials with the current settings.
    pub ready: bool,
    pub hint: Option<String>,
    pub install_command: &'static str,
    pub login_command: &'static str,
    pub supports_approvals: bool,
    pub models: Vec<&'static str>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DesktopApp {
    pub name: &'static str,
    pub installed: bool,
    pub note: &'static str,
}

#[derive(Debug, Clone, Serialize)]
pub struct Detection {
    pub providers: Vec<ProviderStatus>,
    pub desktop_apps: Vec<DesktopApp>,
}

pub async fn detect_all(settings: &Settings) -> Detection {
    let futs = ProviderKind::ALL.map(|k| detect(k, settings));
    let providers = futures::future::join_all(futs).await;
    Detection {
        providers,
        desktop_apps: detect_desktop_apps(),
    }
}

async fn run_capture(kind: ProviderKind, bin: &std::path::Path, settings: &Settings, args: &[&str]) -> Option<(bool, String)> {
    let ps = settings.provider(kind);
    let cwd = std::env::temp_dir();
    let mut cmd = base_command(kind, bin, &ps, &cwd);
    cmd.args(args);
    cmd.stdin(std::process::Stdio::null());
    let out = tokio::time::timeout(Duration::from_secs(20), cmd.output()).await.ok()?.ok()?;
    let mut s = String::from_utf8_lossy(&out.stdout).to_string();
    s.push_str(&String::from_utf8_lossy(&out.stderr));
    Some((out.status.success(), s))
}

pub async fn detect(kind: ProviderKind, settings: &Settings) -> ProviderStatus {
    let ps = settings.provider(kind);
    let bin = find_binary(kind, &ps);
    let has_api_key = ps.api_key.as_deref().is_some_and(|k| !k.is_empty());
    let mut st = ProviderStatus {
        kind,
        label: kind.label(),
        installed: bin.is_some(),
        binary: bin.as_ref().map(|b| b.display().to_string()),
        version: None,
        logged_in: false,
        auth_method: None,
        account: None,
        source: ps.source,
        has_api_key,
        ready: false,
        hint: None,
        install_command: match kind {
            ProviderKind::Claude => "npm install -g @anthropic-ai/claude-code",
            ProviderKind::Codex => "npm install -g @openai/codex",
            ProviderKind::Gemini => "npm install -g @google/gemini-cli",
        },
        login_command: match kind {
            ProviderKind::Claude => "claude auth login",
            ProviderKind::Codex => "codex login",
            ProviderKind::Gemini => "gemini",
        },
        supports_approvals: kind == ProviderKind::Claude,
        models: match kind {
            ProviderKind::Claude => vec!["default", "opus", "sonnet", "haiku", "opusplan"],
            ProviderKind::Codex => vec!["default", "gpt-5-codex", "gpt-5"],
            ProviderKind::Gemini => vec!["default", "gemini-2.5-pro", "gemini-2.5-flash"],
        },
    };
    let Some(bin) = bin else {
        st.hint = Some(format!("{} is not installed. Install it with: {}", kind.label(), st.install_command));
        return st;
    };

    if let Some((_, v)) = run_capture(kind, &bin, settings, &["--version"]).await {
        st.version = v.lines().find(|l| !l.trim().is_empty()).map(|l| l.trim().to_string());
    }

    match kind {
        ProviderKind::Claude => detect_claude(&bin, settings, &mut st).await,
        ProviderKind::Codex => detect_codex(&bin, settings, &mut st).await,
        ProviderKind::Gemini => detect_gemini(&mut st),
    }

    st.ready = match ps.source {
        CredentialSource::Subscription => st.logged_in,
        CredentialSource::ApiKey => has_api_key,
    };
    if !st.ready && st.hint.is_none() {
        st.hint = Some(match ps.source {
            CredentialSource::Subscription => format!(
                "Not signed in. Run `{}` in a terminal once, then refresh.",
                st.login_command
            ),
            CredentialSource::ApiKey => "API key mode is on but no key is saved.".to_string(),
        });
    }
    st
}

async fn detect_claude(bin: &std::path::Path, settings: &Settings, st: &mut ProviderStatus) {
    if let Some((_, out)) = run_capture(ProviderKind::Claude, bin, settings, &["auth", "status", "--json"]).await {
        if let Some(v) = first_json_object(&out) {
            st.logged_in = v.get("loggedIn").and_then(Value::as_bool).unwrap_or(false);
            st.auth_method = v.get("authMethod").and_then(Value::as_str).map(|m| match m {
                "oauth_token" | "claude.ai" | "oauth" => "Claude subscription".to_string(),
                "api_key" => "API key".to_string(),
                other => other.to_string(),
            });
            st.account = v
                .get("email")
                .or_else(|| v.get("emailAddress"))
                .and_then(Value::as_str)
                .map(str::to_string);
        }
    }
    if st.account.is_none() {
        // ~/.claude.json keeps the signed-in account's email (not a secret).
        if let Some(home) = dirs::home_dir() {
            if let Ok(s) = std::fs::read_to_string(home.join(".claude.json")) {
                if let Ok(v) = serde_json::from_str::<Value>(&s) {
                    st.account = v
                        .pointer("/oauthAccount/emailAddress")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                }
            }
        }
    }
}

async fn detect_codex(bin: &std::path::Path, settings: &Settings, st: &mut ProviderStatus) {
    if let Some((ok, out)) = run_capture(ProviderKind::Codex, bin, settings, &["login", "status"]).await {
        let lower = out.to_lowercase();
        st.logged_in = ok && lower.contains("logged in") && !lower.contains("not logged in");
        if st.logged_in {
            st.auth_method = Some(if lower.contains("chatgpt") {
                "ChatGPT plan".to_string()
            } else if lower.contains("api key") {
                "API key".to_string()
            } else {
                out.lines().next().unwrap_or("").trim().to_string()
            });
        }
    }
}

fn detect_gemini(st: &mut ProviderStatus) {
    let Some(home) = dirs::home_dir() else { return };
    let dir = home.join(".gemini");
    if dir.join("oauth_creds.json").is_file() {
        st.logged_in = true;
        st.auth_method = Some("Google account".to_string());
    }
    if let Ok(s) = std::fs::read_to_string(dir.join("google_accounts.json")) {
        if let Ok(v) = serde_json::from_str::<Value>(&s) {
            st.account = v.get("active").and_then(Value::as_str).map(str::to_string);
        }
    }
    if !st.logged_in {
        st.hint = Some("Not signed in. Run `gemini` in a terminal, choose \"Login with Google\", then refresh.".into());
    }
}

fn detect_desktop_apps() -> Vec<DesktopApp> {
    #[cfg(target_os = "macos")]
    let installed = std::path::Path::new("/Applications/Claude.app").exists()
        || dirs::home_dir().is_some_and(|h| h.join("Applications/Claude.app").exists());
    #[cfg(target_os = "windows")]
    let installed = dirs::data_local_dir().is_some_and(|d| d.join("AnthropicClaude").exists());
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let installed = false;
    vec![DesktopApp {
        name: "Claude Desktop",
        installed,
        note: "Claude Desktop keeps its sign-in to itself. The same Claude subscription works here through Claude Code: run `claude auth login` once and pick your Claude account.",
    }]
}

/// The CLI may print a banner before its JSON; take the first object.
fn first_json_object(s: &str) -> Option<Value> {
    let start = s.find('{')?;
    let end = s.rfind('}')?;
    serde_json::from_str(&s[start..=end]).ok()
}
