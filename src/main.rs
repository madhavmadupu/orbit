//! Supergravity: a local agent manager for the agent CLIs you already use.

mod config;
mod events;
mod manager;
mod providers;
mod server;
mod workspace;

use std::net::SocketAddr;
use std::path::PathBuf;

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use rand::Rng;

#[derive(Parser)]
#[command(name = "supergravity", version, about = "Run Claude Code, Codex and Gemini agents from one window, on the logins you already have.")]
struct Cli {
    /// Port for the local UI (127.0.0.1 only).
    #[arg(long, default_value_t = 4317)]
    port: u16,
    /// Do not open a browser window.
    #[arg(long)]
    no_open: bool,
    /// Where conversations and settings are kept (default: the platform data folder).
    #[arg(long)]
    data_dir: Option<PathBuf>,
    /// Fixed access token instead of a fresh one each launch.
    #[arg(long, env = "SUPERGRAVITY_TOKEN")]
    token: Option<String>,
    #[command(subcommand)]
    command: Option<Cmd>,
}

#[derive(Subcommand)]
enum Cmd {
    /// Show which agent CLIs are installed and signed in, then exit.
    Doctor,
}

#[tokio::main]
async fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "supergravity=info".into()))
        .with_target(false)
        .init();
    let cli = Cli::parse();
    providers::adopt_login_shell_path();

    let paths = config::Paths::resolve(cli.data_dir.clone());
    let manager = manager::Manager::load(paths)?;

    if let Some(Cmd::Doctor) = cli.command {
        let d = manager.detection(true).await;
        for p in &d.providers {
            let mark = if p.ready { "ready" } else if p.installed { "not ready" } else { "missing" };
            println!("{:<12} {:<10} {}", p.label, mark, p.version.clone().unwrap_or_default());
            if let Some(b) = &p.binary { println!("             binary:  {b}"); }
            if let Some(a) = &p.auth_method { println!("             login:   {a}{}", p.account.as_ref().map(|x| format!(" ({x})")).unwrap_or_default()); }
            if let Some(h) = &p.hint { println!("             hint:    {h}"); }
        }
        for a in &d.desktop_apps {
            if a.installed { println!("{:<12} installed  {}", a.name, a.note); }
        }
        return Ok(());
    }

    let token = cli.token.clone().unwrap_or_else(|| {
        let bytes: [u8; 24] = rand::rng().random();
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    });

    let mut listener = None;
    let mut port = cli.port;
    for p in cli.port..cli.port.saturating_add(20) {
        if let Ok(l) = tokio::net::TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], p))).await {
            listener = Some(l);
            port = p;
            break;
        }
    }
    let listener = listener.context("no free port for the UI")?;
    let state = server::AppState { manager: manager.clone(), token: token.clone(), port };
    let app = server::router(state);
    let url = format!("http://127.0.0.1:{port}/#token={token}");
    println!("\n  Supergravity is running.\n  Open: {url}\n  Press Ctrl+C to stop.\n");

    // Warm the provider check so the first screen is fast.
    let m2 = manager.clone();
    tokio::spawn(async move { m2.detection(true).await; });

    if !cli.no_open {
        open_browser(&url);
    }

    let m3 = manager.clone();
    axum::serve(listener, app)
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            m3.shutdown().await;
        })
        .await?;
    Ok(())
}

fn open_browser(url: &str) {
    let r = if cfg!(target_os = "macos") {
        std::process::Command::new("open").arg(url).spawn()
    } else if cfg!(windows) {
        std::process::Command::new("cmd").args(["/C", "start", "", url]).spawn()
    } else {
        std::process::Command::new("xdg-open").arg(url).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn()
    };
    if r.is_err() {
        tracing::info!("Could not open a browser; use the link above.");
    }
}
