//! Conversations ("agents" in the UI): their history on disk, their running
//! CLI process, and the live broadcast the UI listens to.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc};

use crate::config::{Paths, Settings};
use crate::events::{now_ms, truncate, Envelope, Event};
use crate::providers::claude::{ClaudeSession, SessionOut, SpawnOptions};
use crate::providers::detect::{detect_all, Detection};
use crate::providers::{base_command, codex, find_binary, gemini, spawn_oneshot, Mode, OneShot, ProviderKind};

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    #[default]
    Idle,
    Running,
    /// Waiting for the person to approve a tool call.
    Waiting,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConvMeta {
    pub id: String,
    pub title: String,
    pub workspace: String,
    pub provider: ProviderKind,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub mode: Mode,
    /// The CLI's own session id, used to resume.
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub status: Status,
    pub created_at: i64,
    pub updated_at: i64,
    #[serde(default)]
    pub preview: Option<String>,
    #[serde(default)]
    pub pending_approvals: usize,
    #[serde(default)]
    pub cost_usd: f64,
    #[serde(default)]
    pub turns: u32,
    #[serde(default)]
    pub archived: bool,
    /// Tools the person chose "Always allow" for in this conversation.
    #[serde(default)]
    pub always_allow: Vec<String>,
    /// The person has seen the latest result (drives the inbox dot).
    #[serde(default)]
    pub unread: bool,
}

enum Runtime {
    None,
    Claude(ClaudeSession),
    OneShot(OneShot),
}

pub struct Conversation {
    pub meta: Mutex<ConvMeta>,
    events: Mutex<Vec<Envelope>>,
    pub tx: broadcast::Sender<Envelope>,
    runtime: tokio::sync::Mutex<Runtime>,
    generation: AtomicU64,
    interrupted: std::sync::atomic::AtomicBool,
    dir: PathBuf,
}

impl Conversation {
    fn new(meta: ConvMeta, events: Vec<Envelope>, dir: PathBuf) -> Arc<Conversation> {
        let (tx, _) = broadcast::channel(2048);
        Arc::new(Conversation {
            meta: Mutex::new(meta),
            events: Mutex::new(events),
            tx,
            runtime: tokio::sync::Mutex::new(Runtime::None),
            generation: AtomicU64::new(0),
            interrupted: Default::default(),
            dir,
        })
    }

    pub fn meta(&self) -> ConvMeta {
        self.meta.lock().unwrap().clone()
    }

    pub fn events_after(&self, after: u64) -> Vec<Envelope> {
        self.events.lock().unwrap().iter().filter(|e| e.seq > after).cloned().collect()
    }

    fn save_meta(&self) {
        let m = self.meta();
        let _ = std::fs::create_dir_all(&self.dir);
        let tmp = self.dir.join("meta.json.tmp");
        if std::fs::write(&tmp, serde_json::to_vec_pretty(&m).unwrap_or_default()).is_ok() {
            let _ = std::fs::rename(&tmp, self.dir.join("meta.json"));
        }
    }

    /// Record an event, write it to disk and send it to listeners.
    fn push(&self, event: Event) -> Envelope {
        let env = if event.is_persistent() {
            let mut evs = self.events.lock().unwrap();
            let seq = evs.last().map(|e| e.seq).unwrap_or(0) + 1;
            let env = Envelope { seq, ts: now_ms(), event };
            if let Ok(mut f) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(self.dir.join("events.jsonl"))
            {
                let _ = writeln!(f, "{}", serde_json::to_string(&env).unwrap_or_default());
            }
            evs.push(env.clone());
            env
        } else {
            Envelope { seq: 0, ts: now_ms(), event }
        };
        let _ = self.tx.send(env.clone());
        env
    }
}

pub struct Manager {
    convs: RwLock<HashMap<String, Arc<Conversation>>>,
    pub settings: RwLock<Settings>,
    paths: Paths,
    /// Conversation list changes and usage windows, for the sidebar.
    pub inbox: broadcast::Sender<Value>,
    usage: Mutex<HashMap<String, Value>>,
    detection: tokio::sync::Mutex<Option<Detection>>,
}

#[derive(Debug, Deserialize)]
pub struct NewConversation {
    pub workspace: String,
    pub provider: ProviderKind,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub mode: Option<Mode>,
    pub prompt: String,
}

#[derive(Debug, Deserialize, Default)]
pub struct ConvPatch {
    pub title: Option<String>,
    pub mode: Option<Mode>,
    pub model: Option<String>,
    pub archived: Option<bool>,
    pub unread: Option<bool>,
}

impl Manager {
    pub fn load(paths: Paths) -> Result<Arc<Manager>> {
        let settings = Settings::load(&paths.settings)?;
        let conv_root = paths.data.join("conversations");
        std::fs::create_dir_all(&conv_root).with_context(|| format!("creating {}", conv_root.display()))?;
        let mut convs = HashMap::new();
        for entry in std::fs::read_dir(&conv_root)?.flatten() {
            let dir = entry.path();
            let Ok(raw) = std::fs::read_to_string(dir.join("meta.json")) else { continue };
            let Ok(mut meta) = serde_json::from_str::<ConvMeta>(&raw) else { continue };
            let events: Vec<Envelope> = std::fs::read_to_string(dir.join("events.jsonl"))
                .unwrap_or_default()
                .lines()
                .filter_map(|l| serde_json::from_str(l).ok())
                .collect();
            // Processes do not survive a restart.
            if matches!(meta.status, Status::Running | Status::Waiting) {
                meta.status = Status::Idle;
                meta.pending_approvals = 0;
            }
            convs.insert(meta.id.clone(), Conversation::new(meta, events, dir));
        }
        let (inbox, _) = broadcast::channel(1024);
        Ok(Arc::new(Manager {
            convs: RwLock::new(convs),
            settings: RwLock::new(settings),
            paths,
            inbox,
            usage: Mutex::new(HashMap::new()),
            detection: tokio::sync::Mutex::new(None),
        }))
    }

    pub fn save_settings(&self) -> Result<()> {
        self.settings.read().unwrap().save(&self.paths.settings)
    }

    pub async fn detection(&self, refresh: bool) -> Detection {
        let mut d = self.detection.lock().await;
        if refresh || d.is_none() {
            let s = self.settings.read().unwrap().clone();
            *d = Some(detect_all(&s).await);
        }
        d.clone().unwrap()
    }

    pub fn usage(&self) -> Value {
        json!(self.usage.lock().unwrap().clone())
    }

    pub fn list(&self) -> Vec<ConvMeta> {
        let mut v: Vec<ConvMeta> = self.convs.read().unwrap().values().map(|c| c.meta()).collect();
        v.sort_by_key(|c| std::cmp::Reverse(c.updated_at));
        v
    }

    pub fn get(&self, id: &str) -> Option<Arc<Conversation>> {
        self.convs.read().unwrap().get(id).cloned()
    }

    fn announce(&self, c: &Conversation) {
        c.save_meta();
        let _ = self.inbox.send(json!({ "type": "conversation", "meta": c.meta() }));
    }

    pub fn add_workspace(&self, path: &str) -> Result<String> {
        let p = std::fs::canonicalize(expand_home(path))
            .with_context(|| format!("{path} does not exist"))?;
        if !p.is_dir() {
            bail!("{} is not a folder", p.display());
        }
        let s = p.display().to_string();
        {
            let mut st = self.settings.write().unwrap();
            st.workspaces.retain(|w| w != &s);
            st.workspaces.insert(0, s.clone());
            st.workspaces.truncate(30);
        }
        self.save_settings()?;
        Ok(s)
    }

    pub async fn create(self: &Arc<Self>, req: NewConversation) -> Result<ConvMeta> {
        let workspace = self.add_workspace(&req.workspace)?;
        if req.prompt.trim().is_empty() {
            bail!("Write a task for the agent first.");
        }
        let id = uuid::Uuid::new_v4().to_string();
        let now = now_ms();
        let default_model = self.settings.read().unwrap().provider(req.provider).default_model;
        let meta = ConvMeta {
            id: id.clone(),
            title: title_from(&req.prompt),
            workspace,
            provider: req.provider,
            model: req.model.filter(|m| !m.is_empty()).or(default_model),
            mode: req.mode.unwrap_or_default(),
            session_id: None,
            status: Status::Idle,
            created_at: now,
            updated_at: now,
            preview: None,
            pending_approvals: 0,
            cost_usd: 0.0,
            turns: 0,
            archived: false,
            always_allow: vec![],
            unread: false,
        };
        let dir = self.paths.data.join("conversations").join(&id);
        std::fs::create_dir_all(&dir)?;
        let conv = Conversation::new(meta, vec![], dir);
        conv.save_meta();
        self.convs.write().unwrap().insert(id.clone(), conv.clone());
        {
            let mut s = self.settings.write().unwrap();
            s.default_provider = Some(req.provider);
        }
        let _ = self.save_settings();
        self.send(&id, &req.prompt).await?;
        Ok(conv.meta())
    }

    pub fn patch(&self, id: &str, p: ConvPatch) -> Result<ConvMeta> {
        let c = self.get(id).ok_or_else(|| anyhow!("No such conversation"))?;
        let mut restart = false;
        {
            let mut m = c.meta.lock().unwrap();
            if let Some(t) = p.title.filter(|t| !t.trim().is_empty()) {
                m.title = truncate(t.trim(), 120);
            }
            if let Some(mode) = p.mode {
                restart |= m.mode != mode;
                m.mode = mode;
            }
            if let Some(model) = p.model {
                let model = Some(model).filter(|m| !m.is_empty());
                restart |= m.model != model;
                m.model = model;
            }
            if let Some(a) = p.archived {
                m.archived = a;
            }
            if let Some(u) = p.unread {
                m.unread = u;
            }
        }
        if restart {
            // Claude Code takes mode and model as start-up flags. An idle
            // process is stopped so the next message resumes with the new
            // ones; a busy one switches after its turn.
            let c2 = c.clone();
            tokio::spawn(async move {
                let mut rt = c2.runtime.lock().await;
                if matches!(c2.meta().status, Status::Idle | Status::Error) {
                    *rt = Runtime::None;
                }
            });
            let m = c.meta();
            c.push(Event::Notice {
                text: format!(
                    "Settings changed: mode {}, model {}.",
                    mode_label(m.mode),
                    m.model.as_deref().unwrap_or("default")
                ),
            });
        }
        self.announce(&c);
        Ok(c.meta())
    }

    pub async fn delete(&self, id: &str) -> Result<()> {
        let c = self.convs.write().unwrap().remove(id).ok_or_else(|| anyhow!("No such conversation"))?;
        *c.runtime.lock().await = Runtime::None;
        let _ = std::fs::remove_dir_all(&c.dir);
        let _ = self.inbox.send(json!({ "type": "deleted", "id": id }));
        Ok(())
    }

    /// Send a message: start or resume the CLI as needed.
    pub async fn send(self: &Arc<Self>, id: &str, text: &str) -> Result<()> {
        let c = self.get(id).ok_or_else(|| anyhow!("No such conversation"))?;
        let text = text.trim();
        if text.is_empty() {
            bail!("The message is empty.");
        }
        let meta = c.meta();
        let mut rt = c.runtime.lock().await;
        let busy = matches!(meta.status, Status::Running | Status::Waiting);
        if busy && meta.provider != ProviderKind::Claude {
            bail!("{} is still working. Wait for it to finish or stop it first.", meta.provider.label());
        }

        let settings = self.settings.read().unwrap().provider(meta.provider);
        let binary = find_binary(meta.provider, &settings).ok_or_else(|| {
            anyhow!("{} is not installed or not on PATH.", meta.provider.label())
        })?;
        let cwd = PathBuf::from(&meta.workspace);
        if !cwd.is_dir() {
            bail!("The workspace folder {} no longer exists.", meta.workspace);
        }

        c.push(Event::UserMessage { text: text.to_string() });
        {
            let mut m = c.meta.lock().unwrap();
            m.status = Status::Running;
            m.updated_at = now_ms();
            m.unread = false;
        }
        c.interrupted.store(false, Ordering::SeqCst);
        self.announce(&c);

        let start = |c: &Arc<Conversation>| -> (u64, mpsc::UnboundedSender<SessionOut>) {
            let gen = c.generation.fetch_add(1, Ordering::SeqCst) + 1;
            let (tx, rx) = mpsc::unbounded_channel();
            let me = self.clone();
            let conv = c.clone();
            tokio::spawn(async move { me.pump(conv, gen, rx).await });
            (gen, tx)
        };

        let result: Result<()> = match meta.provider {
            ProviderKind::Claude => {
                if !matches!(*rt, Runtime::Claude(_)) {
                    let (_, tx) = start(&c);
                    let s = ClaudeSession::spawn(
                        SpawnOptions {
                            binary: &binary,
                            settings: &settings,
                            cwd: &cwd,
                            model: meta.model.as_deref(),
                            mode: meta.mode,
                            resume: meta.session_id.as_deref(),
                        },
                        tx,
                    );
                    match s {
                        Ok(s) => *rt = Runtime::Claude(s),
                        Err(e) => {
                            drop(rt);
                            self.fail(&c, &format!("Could not start Claude Code: {e:#}"));
                            return Err(e);
                        }
                    }
                }
                if let Runtime::Claude(s) = &*rt {
                    s.send_user(text);
                }
                Ok(())
            }
            ProviderKind::Codex | ProviderKind::Gemini => {
                let mut cmd = base_command(meta.provider, &binary, &settings, &cwd);
                let parser: Box<dyn crate::providers::OneShotParser> = match meta.provider {
                    ProviderKind::Codex => {
                        cmd.args(codex::build_args(text, meta.model.as_deref(), meta.mode, meta.session_id.as_deref()));
                        Box::new(codex::CodexParser::default())
                    }
                    _ => {
                        let resume = meta.session_id.is_some();
                        let sid = meta.session_id.clone().unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
                        cmd.args(gemini::build_args(text, meta.model.as_deref(), meta.mode, &sid, resume));
                        Box::new(gemini::GeminiParser::default())
                    }
                };
                let (_, tx) = start(&c);
                match spawn_oneshot(cmd, parser, tx) {
                    Ok(h) => {
                        *rt = Runtime::OneShot(h);
                        Ok(())
                    }
                    Err(e) => {
                        drop(rt);
                        self.fail(&c, &format!("Could not start {}: {e:#}", meta.provider.label()));
                        Err(e)
                    }
                }
            }
        };
        result
    }

    fn fail(&self, c: &Conversation, msg: &str) {
        c.push(Event::Error { message: msg.to_string() });
        {
            let mut m = c.meta.lock().unwrap();
            m.status = Status::Error;
            m.pending_approvals = 0;
            m.updated_at = now_ms();
            m.unread = true;
        }
        self.announce(c);
    }

    /// Route one process's output into the conversation.
    async fn pump(self: Arc<Self>, c: Arc<Conversation>, gen: u64, mut rx: mpsc::UnboundedReceiver<SessionOut>) {
        while let Some(out) = rx.recv().await {
            let current = c.generation.load(Ordering::SeqCst) == gen;
            match out {
                SessionOut::Event(e) => self.on_event(&c, e).await,
                SessionOut::Exited { code, stderr } => {
                    if !current {
                        break;
                    }
                    {
                        let mut rt = c.runtime.lock().await;
                        *rt = Runtime::None;
                    }
                    let status = c.meta().status;
                    if matches!(status, Status::Running | Status::Waiting) {
                        if c.interrupted.swap(false, Ordering::SeqCst) {
                            c.push(Event::Notice { text: "Stopped.".into() });
                            let mut m = c.meta.lock().unwrap();
                            m.status = Status::Idle;
                            m.pending_approvals = 0;
                        } else {
                            let tail = stderr_summary(&stderr);
                            let msg = match (code, tail.is_empty()) {
                                (_, false) => format!("{} exited: {tail}", c.meta().provider.label()),
                                (Some(code), true) => format!("{} exited with code {code}.", c.meta().provider.label()),
                                (None, true) => format!("{} stopped.", c.meta().provider.label()),
                            };
                            self.fail(&c, &msg);
                            continue;
                        }
                        self.announce(&c);
                    }
                    break;
                }
            }
        }
    }

    async fn on_event(&self, c: &Arc<Conversation>, mut e: Event) {
        // A turn the person stopped ends "with an error" as far as the CLI is
        // concerned; show it as stopped instead of as a failure.
        if c.interrupted.load(Ordering::SeqCst) {
            match &mut e {
                Event::Error { .. } => e = Event::Notice { text: "Stopped.".into() },
                Event::TurnComplete { is_error, .. } => *is_error = false,
                _ => {}
            }
        }
        match &e {
            Event::SessionStarted { session_id, .. } => {
                if !session_id.is_empty() {
                    c.meta.lock().unwrap().session_id = Some(session_id.clone());
                    c.save_meta();
                }
            }
            Event::RateLimit { window, utilization, resets_at, status } => {
                let provider = c.meta().provider;
                self.usage.lock().unwrap().insert(
                    format!("{provider:?}:{window}").to_lowercase(),
                    json!({ "provider": provider, "window": window, "utilization": utilization, "resets_at": resets_at, "status": status }),
                );
                let _ = self.inbox.send(json!({ "type": "usage", "usage": self.usage() }));
                return;
            }
            Event::PermissionRequest { request_id, tool_name, .. } => {
                let m = c.meta();
                let auto = m.mode == Mode::Autopilot || m.always_allow.iter().any(|t| t == tool_name);
                if auto {
                    let rt = c.runtime.lock().await;
                    if let Runtime::Claude(s) = &*rt {
                        s.respond(request_id, true, None);
                    }
                    drop(rt);
                    c.push(Event::PermissionResolved { request_id: request_id.clone(), allow: true, auto: true });
                    return;
                }
                c.push(e.clone());
                {
                    let mut m = c.meta.lock().unwrap();
                    m.pending_approvals += 1;
                    m.status = Status::Waiting;
                    m.unread = true;
                    m.updated_at = now_ms();
                }
                self.announce(c);
                return;
            }
            Event::AssistantText { text } => {
                let mut m = c.meta.lock().unwrap();
                m.preview = Some(truncate(text.lines().find(|l| !l.trim().is_empty()).unwrap_or(""), 140));
                m.updated_at = now_ms();
            }
            Event::TurnComplete { is_error, cost_usd, .. } => {
                {
                    let mut m = c.meta.lock().unwrap();
                    m.status = if *is_error && !c.interrupted.load(Ordering::SeqCst) { Status::Error } else { Status::Idle };
                    m.turns += 1;
                    m.pending_approvals = 0;
                    if let Some(cost) = cost_usd {
                        m.cost_usd += cost;
                    }
                    m.updated_at = now_ms();
                    m.unread = true;
                }
                c.interrupted.store(false, Ordering::SeqCst);
                c.push(e);
                self.announce(c);
                return;
            }
            _ => {}
        }
        c.push(e);
    }

    pub async fn respond(
        &self,
        id: &str,
        request_id: &str,
        allow: bool,
        always: bool,
        message: Option<&str>,
    ) -> Result<()> {
        let c = self.get(id).ok_or_else(|| anyhow!("No such conversation"))?;
        let rt = c.runtime.lock().await;
        let Runtime::Claude(s) = &*rt else {
            bail!("This agent is no longer running, so the request has expired.");
        };
        let note = message.map(str::trim).filter(|m| !m.is_empty()).map(|m| {
            let m: String = m.chars().take(2000).collect();
            format!("The person declined this action in Supergravity and said: {m}")
        });
        if !s.respond(request_id, allow, note.as_deref()) {
            bail!("That request was already answered or has expired.");
        }
        drop(rt);
        if allow && always {
            let tool = c.events.lock().unwrap().iter().rev().find_map(|e| match &e.event {
                Event::PermissionRequest { request_id: r, tool_name, .. } if r == request_id => Some(tool_name.clone()),
                _ => None,
            });
            if let Some(t) = tool {
                let mut m = c.meta.lock().unwrap();
                if !m.always_allow.contains(&t) {
                    m.always_allow.push(t);
                }
            }
        }
        c.push(Event::PermissionResolved { request_id: request_id.to_string(), allow, auto: false });
        {
            let mut m = c.meta.lock().unwrap();
            m.pending_approvals = m.pending_approvals.saturating_sub(1);
            if m.pending_approvals == 0 && m.status == Status::Waiting {
                m.status = Status::Running;
            }
        }
        self.announce(&c);
        Ok(())
    }

    pub async fn interrupt(&self, id: &str) -> Result<()> {
        let c = self.get(id).ok_or_else(|| anyhow!("No such conversation"))?;
        c.interrupted.store(true, Ordering::SeqCst);
        let mut rt = c.runtime.lock().await;
        match &mut *rt {
            Runtime::Claude(s) => {
                for rid in s.pending_ids() {
                    s.respond(&rid, false, Some("The person stopped the agent."));
                }
                s.interrupt();
                // If Claude Code does not wind down promptly, stop the process.
                let c2 = c.clone();
                let gen = c.generation.load(Ordering::SeqCst);
                tokio::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(8)).await;
                    if c2.generation.load(Ordering::SeqCst) == gen
                        && matches!(c2.meta().status, Status::Running | Status::Waiting)
                    {
                        if let Runtime::Claude(s) = &mut *c2.runtime.lock().await {
                            s.kill();
                        }
                    }
                });
            }
            Runtime::OneShot(h) => h.kill(),
            Runtime::None => {
                drop(rt);
                let mut m = c.meta.lock().unwrap();
                m.status = Status::Idle;
                m.pending_approvals = 0;
                drop(m);
                self.announce(&c);
            }
        }
        Ok(())
    }

    /// Stop every process (on shutdown).
    pub async fn shutdown(&self) {
        let convs: Vec<_> = self.convs.read().unwrap().values().cloned().collect();
        for c in convs {
            *c.runtime.lock().await = Runtime::None;
        }
    }
}

fn mode_label(m: Mode) -> &'static str {
    match m {
        Mode::Plan => "Plan",
        Mode::Ask => "Ask",
        Mode::AutoEdit => "Auto-edit",
        Mode::Autopilot => "Autopilot",
    }
}

fn title_from(prompt: &str) -> String {
    let line = prompt.lines().find(|l| !l.trim().is_empty()).unwrap_or("New agent").trim();
    truncate(line, 70)
}

fn stderr_summary(s: &str) -> String {
    let lines: Vec<&str> = s.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let start = lines.len().saturating_sub(6);
    truncate(&lines[start..].join("\n"), 1200)
}

pub fn expand_home(p: &str) -> PathBuf {
    if let Some(rest) = p.strip_prefix("~") {
        if let Some(h) = dirs::home_dir() {
            return h.join(rest.trim_start_matches(['/', '\\']));
        }
    }
    PathBuf::from(p)
}

/// Resolve `rel` inside `workspace`, refusing anything that escapes it.
pub fn resolve_in(workspace: &Path, rel: &str) -> Result<PathBuf> {
    let root = std::fs::canonicalize(workspace)?;
    let rel = rel.trim_start_matches(['/', '\\']);
    let p = std::fs::canonicalize(root.join(rel))?;
    if !p.starts_with(&root) {
        bail!("That path is outside the workspace.");
    }
    Ok(p)
}
