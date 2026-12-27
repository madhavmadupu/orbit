# Supergravity

Supergravity is a local agent manager written in Rust. It runs **Claude Code**, **Codex**
and **Gemini CLI** agents from one window, using the logins those tools already
have on your computer. If you can use `claude` in a terminal, you can use it in
Supergravity on the same Claude Pro or Max plan. No API key is needed.

The interface follows the "agent manager" pattern: an inbox of agents on the
left, the conversation in the middle, and the agent's task list, changes and
files on the right.

## How login reuse works

Supergravity does not read, copy or replay anyone's login tokens. It starts each
vendor's own CLI as a child process, and that CLI signs its own requests with its
own login, exactly as it does in a terminal:

| Agent | Supergravity runs | Uses this login | Tool approvals |
|---|---|---|---|
| Claude Code | `claude -p --input-format stream-json --output-format stream-json --permission-prompt-tool stdio`, one process per conversation | `claude auth login` (Claude Pro/Max), checked with `claude auth status` | **In Supergravity**: Allow, Always allow, Deny, or Deny with a note to the agent |
| Codex | `codex exec --json`, one process per turn, `exec resume <thread>` after that | `codex login` (ChatGPT plan), checked with `codex login status` | None. Codex's headless mode never asks; the mode picks its sandbox |
| Gemini CLI | `gemini --output-format stream-json`, one process per turn, `--resume <session>` after that | Gemini CLI's "Login with Google" (`~/.gemini/oauth_creds.json` must exist; Supergravity doesn't read it) | None. Headless Gemini refuses tools that need approval; the mode picks its approval policy |

In subscription mode, Supergravity **removes** `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
`GEMINI_API_KEY` and similar variables from the child's environment, so a stray
key in your shell can't quietly move billing to an API account.

**API keys are optional.** In Settings you can switch any provider to *Use an
API key*. Supergravity then passes the key to that CLI as `ANTHROPIC_API_KEY`,
`CODEX_API_KEY`/`OPENAI_API_KEY` or `GEMINI_API_KEY`. Keys are kept in Supergravity's
settings file with owner-only permissions (0600), and the UI never receives them
back.

**Claude Desktop.** The desktop app keeps its sign-in to itself, and no supported
way exists for another program to use it. Supergravity detects the app and points you to
Claude Code instead: run `claude auth login` once, choose your Claude account,
and the same subscription works in Supergravity.

## Install and run

You need Rust 1.80+ and at least one of the agent CLIs, signed in.

```bash
npm install -g @anthropic-ai/claude-code
```

```bash
claude auth login
```

```bash
cargo install --path .
```

```bash
supergravity
```

Supergravity prints a link such as `http://127.0.0.1:4317/#token=…` and opens your
browser. To see what Supergravity can find without starting the UI, run:

```bash
supergravity doctor
```

Options: `--port <n>` (default 4317; the next free port is used if it's taken),
`--no-open`, `--data-dir <dir>` (keeps settings and history together), and
`--token <t>` or `SUPERGRAVITY_TOKEN` (a fixed access token instead of a fresh one each launch).

Codex and Gemini are optional:

```bash
npm install -g @openai/codex && codex login
```

```bash
npm install -g @google/gemini-cli && gemini
```

## Using it

1. **New agent** (Ctrl+N): write the task, then use the chips under it to pick a workspace folder, an agent, a model and a mode, and press Ctrl+Enter or the send button.
2. The agent's text streams into the conversation. Its tool calls are grouped into steps; click one to see the input and output.
3. When Claude Code wants to run something your mode doesn't pre-approve, an approval card appears and the agent shows a waiting badge in the sidebar and the **Inbox**. Pick an answer with the mouse or keys **1–4**, then press **Enter**: **Allow once**, **Always allow <tool>** (for the rest of this conversation), **Deny**, or **Deny and tell the agent what to do instead**, which sends your note along with the denial.
4. The right panel shows the agent's **task list** (Claude's TodoWrite, Codex's to-do list), the **files it changed** with diffs, the workspace's **Git changes**, and a read-only **file browser**.
5. Reply in the composer. Claude Code accepts messages while it works, and queues them. Codex and Gemini take the next message once the turn ends. **Stop** (or Esc) interrupts the turn. Model and mode can be changed from the composer chips.
6. For Claude Code, the sidebar shows your plan's **5-hour and weekly usage**, as Claude Code reports it.

Modes:

| Mode | Claude Code | Codex | Gemini CLI |
|---|---|---|---|
| Plan | `--permission-mode plan` (read-only) | `--sandbox read-only` | `--approval-mode plan` |
| Ask | `default`: every change asks in Supergravity | `--sandbox workspace-write` | `default` (tools needing approval are refused) |
| Auto-edit (default) | `acceptEdits`: edits go through, commands ask | `--sandbox workspace-write` | `auto_edit` |
| Autopilot | `bypassPermissions`: nothing asks | `--dangerously-bypass-approvals-and-sandbox` | `--yolo` |

Use Autopilot only in a workspace you can throw away.

Conversations persist. After a restart, the next message resumes the CLI's own
session (`--resume` or `exec resume`), so the agent keeps its context.

## Security model

- The server binds to `127.0.0.1` only.
- Every `/api` call needs the per-launch token in an `x-supergravity-token` header. The UI reads the token from the link's `#fragment`, which browsers never send to servers, then removes it from the address bar.
- Because the header is custom, browsers send a CORS preflight before any cross-site request, and Supergravity never approves one. The `Host` header must be the local address, which blocks DNS-rebinding.
- The file browser and diff views only open saved workspaces, and paths are canonicalized so they can't escape the workspace.
- Pages are served with a strict Content-Security-Policy. Agent output is rendered from escaped text only.

## Layout

```
src/
  main.rs              CLI flags, server start-up, `supergravity doctor`
  server.rs            HTTP API, auth and Host checks, SSE streams, embedded UI
  manager.rs           conversations: processes, approvals, history on disk, inbox
  events.rs            the one event model every provider is translated into
  config.rs            settings file (credential source, optional keys, paths)
  workspace.rs         file listing, file reading, git status and diffs
  providers/
    mod.rs             binary discovery, environment for each credential mode
    detect.rs          installed / signed-in detection
    claude.rs          Claude Code stream-JSON session and approval protocol
    codex.rs           Codex `exec --json` arguments and parser
    gemini.rs          Gemini `stream-json` arguments and parser
    tests.rs           parser and argument tests (fixtures in tests/fixtures)
ui/                    index.html, app.js, style.css (no build step, embedded in the binary)
```

Data lives in the platform data folder (`~/.local/share/supergravity` on Linux,
`~/Library/Application Support/supergravity` on macOS, `%APPDATA%\supergravity` on Windows).
Each conversation has a `meta.json` and an append-only `events.jsonl`.

## Tests

```bash
cargo test
```

The parser tests use fixtures that follow the stream formats of Claude Code
2.1, Codex CLI 0.180 and Gemini CLI 0.74. The Claude Code path, including
approvals, follow-ups, resume after a restart and Stop, was also exercised
end to end against a signed-in Claude Code.

## Limits

- Codex and Gemini have no approval round-trip in headless mode, so Supergravity can't show approval cards for them. Choose their mode to match what you're comfortable letting them do.
- Supergravity's UI runs in your browser rather than a native window. A Tauri shell could wrap the same server; the API needs no changes for that.
- The stream formats belong to each CLI and can change between versions. When they do, the fix is usually limited to that provider's parser.
- Anthropic's terms let you use your own Claude Code login on your own computer. Building Supergravity into a product that offers claude.ai login to other people requires Anthropic's approval.
