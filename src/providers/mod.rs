//! The agent CLIs Supergravity drives. Each one runs as a child process under the
//! person's own login, so Supergravity needs no API key and never touches a token.

pub mod claude;
pub mod codex;
pub mod detect;
pub mod gemini;

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tokio::process::Command;

use crate::config::{CredentialSource, ProviderSettings};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[serde(rename_all = "snake_case")]
pub enum ProviderKind {
    Claude,
    Codex,
    Gemini,
}

impl ProviderKind {
    pub const ALL: [ProviderKind; 3] = [ProviderKind::Claude, ProviderKind::Codex, ProviderKind::Gemini];

    pub fn binary_name(self) -> &'static str {
        match self {
            ProviderKind::Claude => "claude",
            ProviderKind::Codex => "codex",
            ProviderKind::Gemini => "gemini",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            ProviderKind::Claude => "Claude Code",
            ProviderKind::Codex => "Codex",
            ProviderKind::Gemini => "Gemini CLI",
        }
    }

    /// Environment variables that would make the CLI bill an API account
    /// instead of the subscription.
    fn key_env_vars(self) -> &'static [&'static str] {
        match self {
            ProviderKind::Claude => &["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
            ProviderKind::Codex => &["OPENAI_API_KEY", "CODEX_API_KEY"],
            ProviderKind::Gemini => &["GEMINI_API_KEY", "GOOGLE_API_KEY"],
        }
    }

    /// Variables an API key is passed in.
    fn key_targets(self) -> &'static [&'static str] {
        match self {
            ProviderKind::Claude => &["ANTHROPIC_API_KEY"],
            ProviderKind::Codex => &["CODEX_API_KEY", "OPENAI_API_KEY"],
            ProviderKind::Gemini => &["GEMINI_API_KEY"],
        }
    }
}

/// How much the agent may do without asking.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    /// Read-only: the agent plans and explains but changes nothing.
    Plan,
    /// Every tool that changes something asks first.
    Ask,
    /// File edits go through; commands still ask (where the CLI can ask).
    #[default]
    AutoEdit,
    /// Nothing asks. Use only in a workspace you can throw away.
    Autopilot,
}

/// Locate a CLI: explicit setting, then PATH, then the usual install folders
/// (apps started from a desktop launcher often get a short PATH).
pub fn find_binary(kind: ProviderKind, settings: &ProviderSettings) -> Option<PathBuf> {
    if let Some(b) = &settings.binary {
        let p = PathBuf::from(b);
        if p.is_file() {
            return Some(p);
        }
    }
    let name = kind.binary_name();
    let exe_names: Vec<String> = if cfg!(windows) {
        vec![format!("{name}.cmd"), format!("{name}.exe"), format!("{name}.ps1"), name.to_string()]
    } else {
        vec![name.to_string()]
    };
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).collect())
        .unwrap_or_default();
    if let Some(home) = dirs::home_dir() {
        for rel in [
            ".claude/local",
            ".local/bin",
            ".npm-global/bin",
            ".bun/bin",
            ".volta/bin",
            ".cargo/bin",
            "bin",
            "AppData/Roaming/npm",
        ] {
            dirs.push(home.join(rel));
        }
    }
    for d in ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"] {
        dirs.push(PathBuf::from(d));
    }
    for d in dirs {
        for n in &exe_names {
            let p = d.join(n);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

/// Build the base command for a provider with the right credentials in its
/// environment. In subscription mode, keys in Supergravity's own environment are
/// removed so the CLI uses its login rather than billing an API account.
pub fn base_command(
    kind: ProviderKind,
    binary: &Path,
    settings: &ProviderSettings,
    cwd: &Path,
) -> Command {
    let mut cmd = Command::new(binary);
    cmd.current_dir(cwd);
    cmd.kill_on_drop(true);
    match settings.source {
        CredentialSource::Subscription => {
            for v in kind.key_env_vars() {
                cmd.env_remove(v);
            }
        }
        CredentialSource::ApiKey => {
            if let Some(key) = settings.api_key.as_deref().filter(|k| !k.is_empty()) {
                for v in kind.key_targets() {
                    cmd.env(v, key);
                }
            }
        }
    }
    // Plain output for parsing, no interactive colour.
    cmd.env("NO_COLOR", "1");
    cmd.env("CI", "1");
    #[cfg(windows)]
    {
        // Avoid a console window flashing for every agent run.
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

/// On macOS and Linux desktops an app may start with a minimal PATH. Ask the
/// login shell for the person's PATH once, so `claude`, `codex` and `gemini`
/// installed through npm, Homebrew or nvm are found.
pub fn adopt_login_shell_path() {
    #[cfg(unix)]
    {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
        let out = std::process::Command::new(&shell)
            .args(["-lic", "printf '__SUPERGRAVITY_PATH__%s' \"$PATH\""])
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output();
        if let Ok(out) = out {
            let s = String::from_utf8_lossy(&out.stdout);
            if let Some(idx) = s.rfind("__SUPERGRAVITY_PATH__") {
                let shell_path = s[idx + "__SUPERGRAVITY_PATH__".len()..].trim();
                if !shell_path.is_empty() {
                    let current = std::env::var("PATH").unwrap_or_default();
                    let mut merged: Vec<String> =
                        shell_path.split(':').map(str::to_string).collect();
                    for p in current.split(':') {
                        if !merged.iter().any(|m| m == p) {
                            merged.push(p.to_string());
                        }
                    }
                    std::env::set_var("PATH", merged.join(":"));
                }
            }
        }
    }
}

/// Parser for CLIs that run one process per turn (Codex, Gemini).
pub trait OneShotParser: Send {
    fn parse_line(&mut self, line: &str) -> Vec<crate::events::Event>;
}

/// A running one-turn process. Dropping it or calling `kill` ends it.
pub struct OneShot {
    kill_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

impl OneShot {
    pub fn kill(&mut self) {
        if let Some(tx) = self.kill_tx.take() {
            let _ = tx.send(());
        }
    }
}

impl Drop for OneShot {
    fn drop(&mut self) {
        self.kill();
    }
}

/// Start a one-turn CLI and stream its parsed events into `out`.
pub fn spawn_oneshot(
    mut cmd: Command,
    mut parser: Box<dyn OneShotParser>,
    out: tokio::sync::mpsc::UnboundedSender<claude::SessionOut>,
) -> anyhow::Result<OneShot> {
    use std::process::Stdio;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};

    cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn()?;
    let stdout = child.stdout.take().ok_or_else(|| anyhow::anyhow!("no stdout"))?;
    let mut stderr = child.stderr.take().ok_or_else(|| anyhow::anyhow!("no stderr"))?;
    let (kill_tx, mut kill_rx) = tokio::sync::oneshot::channel::<()>();
    let stderr_task = tokio::spawn(async move {
        let mut s = Vec::new();
        let _ = stderr.read_to_end(&mut s).await;
        let s = String::from_utf8_lossy(&s).to_string();
        let start = s.len().saturating_sub(8000);
        let start = (start..s.len()).find(|i| s.is_char_boundary(*i)).unwrap_or(0);
        s[start..].to_string()
    });
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        loop {
            tokio::select! {
                line = lines.next_line() => match line {
                    Ok(Some(l)) => {
                        for e in parser.parse_line(&l) {
                            let _ = out.send(claude::SessionOut::Event(e));
                        }
                    }
                    _ => break,
                },
                _ = &mut kill_rx => {
                    let _ = child.start_kill();
                    break;
                }
            }
        }
        let code = child.wait().await.ok().and_then(|s| s.code());
        let stderr = stderr_task.await.unwrap_or_default();
        let _ = out.send(claude::SessionOut::Exited { code, stderr });
    });
    Ok(OneShot { kill_tx: Some(kill_tx) })
}

#[cfg(test)]
mod tests;
