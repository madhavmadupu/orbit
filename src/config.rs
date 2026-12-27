//! Settings kept between runs, in the platform config folder
//! (`~/.config/supergravity/settings.json` on Linux,
//! `~/Library/Application Support/supergravity/settings.json` on macOS).
//!
//! API keys are optional. By default every provider uses the login of its own
//! CLI, and Supergravity never reads or copies those login tokens.

use std::collections::BTreeMap;
use std::path::PathBuf;

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};

use crate::providers::ProviderKind;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum CredentialSource {
    /// Use the CLI's own sign-in (Claude Pro/Max, ChatGPT plan, Google account).
    #[default]
    Subscription,
    /// Pass the API key below to the CLI through its environment.
    ApiKey,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ProviderSettings {
    #[serde(default)]
    pub source: CredentialSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_key: Option<String>,
    /// Absolute path to the CLI, when it is not on PATH.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Settings {
    #[serde(default)]
    pub providers: BTreeMap<ProviderKind, ProviderSettings>,
    #[serde(default)]
    pub workspaces: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_provider: Option<ProviderKind>,
}

impl Settings {
    pub fn provider(&self, kind: ProviderKind) -> ProviderSettings {
        self.providers.get(&kind).cloned().unwrap_or_default()
    }

    pub fn load(path: &PathBuf) -> Result<Settings> {
        match std::fs::read_to_string(path) {
            Ok(s) => serde_json::from_str(&s).with_context(|| format!("parsing {}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Settings::default()),
            Err(e) => Err(e).with_context(|| format!("reading {}", path.display())),
        }
    }

    pub fn save(&self, path: &PathBuf) -> Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(self)?)?;
        restrict_permissions(&tmp);
        std::fs::rename(&tmp, path)?;
        Ok(())
    }
}

/// The file may hold API keys, so only the owner may read it.
fn restrict_permissions(path: &PathBuf) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    let _ = path;
}

pub struct Paths {
    pub settings: PathBuf,
    pub data: PathBuf,
}

impl Paths {
    pub fn resolve(data_dir: Option<PathBuf>) -> Paths {
        // An explicit data folder keeps everything together (handy for tests
        // and portable installs).
        if let Some(d) = data_dir {
            return Paths { settings: d.join("settings.json"), data: d };
        }
        let base_cfg = dirs::config_dir().unwrap_or_else(|| PathBuf::from("."));
        let base_data = dirs::data_dir().unwrap_or_else(|| PathBuf::from("."));
        // The app was called Orbit before; carry its folders over once.
        for base in [&base_cfg, &base_data] {
            let (old, new) = (base.join("orbit"), base.join("supergravity"));
            if old.is_dir() && !new.exists() {
                let _ = std::fs::rename(&old, &new);
            }
        }
        Paths { settings: base_cfg.join("supergravity").join("settings.json"), data: base_data.join("supergravity") }
    }
}
