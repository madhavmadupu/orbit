//! Read-only views of a workspace for the side panel: files, git status, diffs.

use std::path::Path;
use std::process::Stdio;

use anyhow::{bail, Result};
use serde::Serialize;
use tokio::process::Command;

use crate::manager::resolve_in;

#[derive(Serialize)]
pub struct Entry {
    pub name: String,
    pub path: String,
    pub dir: bool,
    pub size: u64,
}

const HIDDEN: &[&str] = &[".git", "node_modules", "target", ".venv", "__pycache__", ".DS_Store", "dist", ".next"];

pub fn list_dir(workspace: &Path, rel: &str) -> Result<Vec<Entry>> {
    let root = std::fs::canonicalize(workspace)?;
    let dir = resolve_in(&root, rel)?;
    let mut out = Vec::new();
    for e in std::fs::read_dir(&dir)?.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if HIDDEN.contains(&name.as_str()) {
            continue;
        }
        let Ok(md) = e.metadata() else { continue };
        let path = e.path();
        let relp = path.strip_prefix(&root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
        out.push(Entry { name, path: relp, dir: md.is_dir(), size: md.len() });
    }
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    out.truncate(2000);
    Ok(out)
}

#[derive(Serialize)]
pub struct FileContent {
    pub path: String,
    pub content: Option<String>,
    pub binary: bool,
    pub truncated: bool,
    pub size: u64,
}

pub fn read_file(workspace: &Path, rel: &str) -> Result<FileContent> {
    let p = resolve_in(workspace, rel)?;
    if p.is_dir() {
        bail!("That is a folder.");
    }
    let size = std::fs::metadata(&p)?.len();
    const MAX: u64 = 1024 * 1024;
    let mut bytes = std::fs::read(&p)?;
    let truncated = size > MAX;
    bytes.truncate(MAX as usize);
    let binary = bytes.iter().take(8000).any(|b| *b == 0);
    Ok(FileContent {
        path: rel.to_string(),
        content: if binary { None } else { Some(String::from_utf8_lossy(&bytes).to_string()) },
        binary,
        truncated,
        size,
    })
}

#[derive(Serialize)]
pub struct GitChange {
    pub path: String,
    pub status: String,
}

#[derive(Serialize)]
pub struct GitStatus {
    pub is_repo: bool,
    pub branch: Option<String>,
    pub changes: Vec<GitChange>,
}

async fn git(workspace: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new("git")
        .args(args)
        .current_dir(workspace)
        .stdin(Stdio::null())
        .output()
        .await
        .ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).to_string())
}

pub async fn status(workspace: &Path) -> GitStatus {
    let Some(out) = git(workspace, &["status", "--porcelain=v1", "-b", "--untracked-files=all"]).await else {
        return GitStatus { is_repo: false, branch: None, changes: vec![] };
    };
    let mut branch = None;
    let mut changes = Vec::new();
    for line in out.lines() {
        if let Some(b) = line.strip_prefix("## ") {
            branch = Some(b.split("...").next().unwrap_or(b).to_string());
            continue;
        }
        if line.len() < 4 {
            continue;
        }
        let code = line[..2].trim().to_string();
        let mut path = line[3..].to_string();
        if let Some((_, to)) = path.split_once(" -> ") {
            path = to.to_string();
        }
        let status = match code.as_str() {
            "??" => "added",
            c if c.contains('A') => "added",
            c if c.contains('D') => "deleted",
            c if c.contains('R') => "renamed",
            _ => "modified",
        };
        changes.push(GitChange { path: path.trim_matches('"').to_string(), status: status.into() });
    }
    GitStatus { is_repo: true, branch, changes }
}

/// Unified diff of one file against HEAD (or the whole file when untracked).
pub async fn diff(workspace: &Path, rel: &str) -> Result<String> {
    // Validate the path even though git does its own resolution.
    let abs = resolve_in(workspace, rel).ok();
    let rel = rel.trim_start_matches('/');
    if let Some(d) = git(workspace, &["diff", "--no-color", "HEAD", "--", rel]).await {
        if !d.trim().is_empty() {
            return Ok(d);
        }
    }
    if let Some(d) = git(workspace, &["diff", "--no-color", "--", rel]).await {
        if !d.trim().is_empty() {
            return Ok(d);
        }
    }
    // Untracked or not a repository: show the file as all-new lines.
    let Some(abs) = abs else { return Ok(String::new()) };
    let content = std::fs::read_to_string(&abs).unwrap_or_default();
    let mut d = format!("--- /dev/null\n+++ b/{rel}\n@@ -0,0 +1,{} @@\n", content.lines().count());
    for l in content.lines().take(5000) {
        d.push('+');
        d.push_str(l);
        d.push('\n');
    }
    Ok(d)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_cannot_escape_the_workspace() {
        let root = tempfile::tempdir().unwrap();
        std::fs::create_dir(root.path().join("src")).unwrap();
        std::fs::write(root.path().join("src/a.txt"), "hi").unwrap();
        assert!(read_file(root.path(), "src/a.txt").unwrap().content.as_deref() == Some("hi"));
        assert!(read_file(root.path(), "/src/a.txt").is_ok());
        assert!(read_file(root.path(), "../../etc/passwd").is_err());
        assert!(list_dir(root.path(), "..").is_err());
        assert_eq!(list_dir(root.path(), "").unwrap()[0].name, "src");
    }
}
