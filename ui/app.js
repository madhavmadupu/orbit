// Orbit UI. Plain JavaScript, no build step, no network access beyond Orbit.
"use strict";

// ---------- token & API ----------
const TOKEN_KEY = "orbit-token";
(function takeToken() {
  const m = location.hash.match(/token=([A-Za-z0-9_.~-]+)/);
  if (m) {
    sessionStorage.setItem(TOKEN_KEY, m[1]);
    history.replaceState(null, "", location.pathname);
  }
})();
const token = () => sessionStorage.getItem(TOKEN_KEY) || "";

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || "GET",
    headers: { "x-orbit-token": token(), ...(opts.body ? { "content-type": "application/json" } : {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch (_) { /* empty body */ }
  if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
  return data;
}

/** Read a server-sent-events response through fetch, so the token header can be sent. */
function streamSSE(path, onEvent, onEnd) {
  const ctrl = new AbortController();
  (async () => {
    try {
      const res = await fetch(path, { headers: { "x-orbit-token": token() }, signal: ctrl.signal });
      if (!res.ok) throw new Error(`stream ${res.status}`);
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let ev = "message";
          const data = [];
          for (const line of chunk.split("\n")) {
            if (line.startsWith("event:")) ev = line.slice(6).trim();
            else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
          }
          if (data.length) onEvent(ev, data.join("\n"));
        }
      }
    } catch (e) {
      if (ctrl.signal.aborted) return;
    }
    if (!ctrl.signal.aborted && onEnd) onEnd();
  })();
  return () => ctrl.abort();
}

// ---------- helpers ----------
const $ = (s, root = document) => root.querySelector(s);
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "html") el.innerHTML = v; // only ever given escaped/sanitized markup
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function toast(msg, err = false) {
  const t = h("div", { class: "toast" + (err ? " err" : "") }, msg);
  $("#toasts").append(t);
  setTimeout(() => t.remove(), err ? 6000 : 3200);
}
function ago(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  return Math.floor(s / 86400) + "d";
}
const base = (p) => (p || "").split(/[\\/]/).filter(Boolean).pop() || p;
const providerLabel = (k) => ({ claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI" }[k] || k);
const modeLabel = (m) => ({ plan: "Plan", ask: "Ask", auto_edit: "Auto-edit", autopilot: "Autopilot" }[m] || m);

// Small, safe Markdown: the text is escaped first, then a few patterns are formatted.
function md(src) {
  const blocks = [];
  let s = String(src || "").replace(/\r\n/g, "\n");
  s = s.replace(/```([\w+-]*)\n?([\s\S]*?)(```|$)/g, (_, lang, code) => {
    blocks.push(`<pre><code>${esc(code.replace(/\n$/, ""))}</code></pre>`);
    return `\u0000${blocks.length - 1}\u0000`;
  });
  s = esc(s);
  const inline = (t) =>
    t
      .replace(/`([^`\n]+)`/g, (_, c) => `<code>${c}</code>`)
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>")
      .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, t2, u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${t2}</a>`);
  const out = [];
  let list = null;
  let para = [];
  const flushPara = () => { if (para.length) { out.push(`<p>${inline(para.join("<br>"))}</p>`); para = []; } };
  const flushList = () => { if (list) { out.push(`<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.tag}>`); list = null; } };
  const lines = s.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const blk = line.match(/^\u0000(\d+)\u0000$/);
    if (blk) { flushPara(); flushList(); out.push(blocks[+blk[1]]); continue; }
    const hd = line.match(/^(#{1,4})\s+(.*)$/);
    if (hd) { flushPara(); flushList(); out.push(`<h${hd[1].length}>${inline(hd[2])}</h${hd[1].length}>`); continue; }
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      flushPara();
      const tag = ul ? "ul" : "ol";
      if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; }
      list.items.push((ul || ol)[1]);
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      flushPara(); flushList();
      const row = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const head = row(line);
      i++;
      const body = [];
      while (i + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[i + 1])) body.push(row(lines[++i]));
      out.push(`<table><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr>${body.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</table>`);
      continue;
    }
    const bq = line.match(/^&gt;\s?(.*)$/);
    if (bq) { flushPara(); flushList(); out.push(`<blockquote>${inline(bq[1])}</blockquote>`); continue; }
    if (!line.trim()) { flushPara(); flushList(); continue; }
    flushList();
    para.push(line);
  }
  flushPara(); flushList();
  return out.join("").replace(/\u0000(\d+)\u0000/g, (_, n) => blocks[+n]);
}

const ICONS = {
  terminal: '<path d="M4 6l4 4-4 4M10 15h6" stroke="currentColor" stroke-width="1.6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>',
  file: '<path d="M6 3h6l4 4v10H6z M12 3v4h4" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linejoin="round"/>',
  edit: '<path d="M4 16l1-4 8-8 3 3-8 8-4 1z" stroke="currentColor" stroke-width="1.5" fill="none" stroke-linejoin="round"/>',
  search: '<circle cx="9" cy="9" r="5" stroke="currentColor" stroke-width="1.6" fill="none"/><path d="M13 13l4 4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>',
  globe: '<circle cx="10" cy="10" r="7" stroke="currentColor" stroke-width="1.5" fill="none"/><path d="M3 10h14M10 3c2.5 2.5 2.5 11.5 0 14M10 3c-2.5 2.5-2.5 11.5 0 14" stroke="currentColor" stroke-width="1.3" fill="none"/>',
  list: '<path d="M7 6h9M7 10h9M7 14h9M4 6h.01M4 10h.01M4 14h.01" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/>',
  agent: '<circle cx="10" cy="10" r="3" fill="currentColor"/><circle cx="10" cy="10" r="7" stroke="currentColor" stroke-width="1.4" fill="none" stroke-dasharray="2 3"/>',
  tool: '<path d="M12 3a4 4 0 00-3.8 5.2L3 13.4V17h3.6l5.2-5.2A4 4 0 1012 3z" stroke="currentColor" stroke-width="1.4" fill="none" stroke-linejoin="round"/>',
  think: '<path d="M10 3a5 5 0 00-3 9v2h6v-2a5 5 0 00-3-9zM8 17h4" stroke="currentColor" stroke-width="1.4" fill="none" stroke-linecap="round"/>',
};
function icon(name) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 20 20");
  s.setAttribute("class", "icon");
  s.innerHTML = ICONS[name] || ICONS.tool;
  return s;
}
function toolIcon(name) {
  const n = (name || "").toLowerCase();
  if (/bash|shell|command|exec/.test(n)) return "terminal";
  if (/write|edit|replace|patch|notebook/.test(n)) return "edit";
  if (/read|file/.test(n)) return "file";
  if (/grep|glob|search_file|find|ls|list/.test(n)) return "search";
  if (/web|fetch|url/.test(n)) return "globe";
  if (/todo|plan/.test(n)) return "list";
  if (/task|agent/.test(n)) return "agent";
  return "tool";
}

// ---------- state ----------
const S = {
  convs: [],
  filter: "all",
  query: "",
  current: null, // conversation id
  meta: null,
  events: [],
  lastSeq: 0,
  stopStream: null,
  detection: null,
  settings: null,
  workspaces: [],
  usage: {},
  homeProvider: null,
  panelTab: "task",
  filesPath: "",
  live: "", // streaming text
  view: { kind: null, path: null }, // panel viewer
};

// ---------- sidebar ----------
function convState(m) {
  if (m.status === "idle" && m.turns > 0) return "idle done";
  return m.status;
}

function renderList() {
  const list = $("#conv-list");
  list.textContent = "";
  const q = S.query.toLowerCase();
  let items = S.convs.filter((c) => (S.filter === "archived" ? c.archived : !c.archived));
  if (S.filter === "inbox") items = items.filter((c) => c.pending_approvals > 0 || c.unread || c.status === "error");
  if (q) items = items.filter((c) => (c.title + " " + (c.preview || "") + " " + c.workspace).toLowerCase().includes(q));
  const inboxN = S.convs.filter((c) => !c.archived && (c.pending_approvals > 0 || c.unread || c.status === "error")).length;
  const ic = $("#inbox-count");
  ic.hidden = inboxN === 0;
  ic.textContent = inboxN;
  document.title = inboxN ? `(${inboxN}) Orbit` : "Orbit";
  if (!items.length) {
    list.append(h("div", { class: "empty-list" }, S.filter === "inbox" ? "Nothing needs you right now." : S.convs.length ? "No agents match." : "No agents yet. Start one with New agent."));
    return;
  }
  const groups = new Map();
  for (const c of items) {
    if (!groups.has(c.workspace)) groups.set(c.workspace, []);
    groups.get(c.workspace).push(c);
  }
  for (const [ws, cs] of groups) {
    const g = h("div", { class: "ws-group" }, h("div", { class: "ws-label", title: ws }, h("span", {}, base(ws)), h("span", {}, cs.length)));
    for (const c of cs) {
      g.append(
        h(
          "div",
          {
            class: "conv-item" + (c.id === S.current ? " active" : "") + (c.unread && c.id !== S.current ? " unread" : ""),
            role: "button",
            tabindex: "0",
            onclick: () => openConv(c.id),
            onkeydown: (e) => { if (e.key === "Enter") openConv(c.id); },
          },
          h("span", { class: "dot " + convState(c), title: c.status }),
          h("span", { class: "t" }, c.title),
          c.pending_approvals > 0 ? h("span", { class: "badge", title: "Waiting for approval" }, c.pending_approvals) : h("span", { class: "time" }, ago(c.updated_at)),
          h("span", { class: "p" }, `${providerLabel(c.provider)} · ${c.status === "waiting" ? "Needs approval" : c.status === "running" ? "Working…" : c.preview || modeLabel(c.mode)}`)
        )
      );
    }
    list.append(g);
  }
}

function renderFoot() {
  const pills = $("#provider-pills");
  pills.textContent = "";
  for (const p of (S.detection && S.detection.providers) || []) {
    pills.append(
      h("button", { class: "pill " + (p.ready ? "ready" : p.installed ? "" : "missing"), title: p.ready ? `${p.label}: ${p.auth_method || "ready"}${p.account ? " · " + p.account : ""}` : p.hint || "", onclick: openSettings },
        h("span", { class: "dot" }), p.label)
    );
  }
  const u = $("#usage");
  u.textContent = "";
  const names = { five_hour: "5-hour limit", seven_day: "Weekly limit", seven_day_opus: "Weekly (Opus)", seven_day_sonnet: "Weekly (Sonnet)" };
  for (const w of Object.values(S.usage || {})) {
    if (w.utilization == null) continue;
    const pct = Math.round(w.utilization * 100);
    const reset = w.resets_at ? new Date(w.resets_at * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
    u.append(
      h("div", { class: "usage-row", title: reset ? `Resets ${new Date(w.resets_at * 1000).toLocaleString()}` : "" },
        h("span", {}, `${providerLabel(w.provider)} · ${names[w.window] || w.window}`),
        h("span", {}, `${pct}%`),
        h("div", { class: "meter" }, h("i", { class: pct >= 80 ? "hot" : "", style: `width:${Math.min(100, pct)}%` })))
    );
  }
}

// ---------- home / launcher ----------
function showHome() {
  if (S.stopStream) S.stopStream();
  S.stopStream = null;
  S.current = null;
  S.meta = null;
  $("#home").hidden = false;
  $("#conv").hidden = true;
  renderList();
  renderHome();
  renderPanel();
  setTimeout(() => $("#home-prompt").focus(), 0);
}

function renderHome() {
  const sel = $("#home-workspace");
  const prev = sel.value;
  sel.textContent = "";
  if (!S.workspaces.length) sel.append(h("option", { value: "" }, "Add a project folder to start"));
  for (const w of S.workspaces) sel.append(h("option", { value: w }, w));
  if (prev && S.workspaces.includes(prev)) sel.value = prev;

  const provs = (S.detection && S.detection.providers) || [];
  if (!S.homeProvider) {
    const def = S.settings && S.settings.default_provider;
    const ready = provs.find((p) => p.kind === def && p.ready) || provs.find((p) => p.ready) || provs[0];
    S.homeProvider = ready ? ready.kind : "claude";
  }
  const seg = $("#home-providers");
  seg.textContent = "";
  for (const p of provs) {
    seg.append(
      h("button", {
        class: "seg" + (p.kind === S.homeProvider ? " active" : "") + (p.ready ? "" : " disabled"),
        role: "radio",
        "aria-checked": p.kind === S.homeProvider ? "true" : "false",
        onclick: () => { S.homeProvider = p.kind; renderHome(); },
      },
      h("span", { class: "dot" + (p.ready ? " idle done" : p.installed ? " waiting" : "") }),
      h("span", {}, p.label, h("div", { class: "sub2" }, p.ready ? (p.source === "api_key" ? "API key" : p.auth_method || "Signed in") : p.installed ? "Not signed in" : "Not installed")))
    );
  }
  if (!provs.length) seg.append(h("span", { class: "muted small" }, "Checking which agents are installed…"));

  const p = provs.find((x) => x.kind === S.homeProvider);
  const msel = $("#home-model");
  const prevModel = msel.dataset.provider === S.homeProvider ? msel.value : null;
  msel.textContent = "";
  msel.dataset.provider = S.homeProvider;
  const defModel = S.settings && S.settings.providers && S.settings.providers[S.homeProvider] && S.settings.providers[S.homeProvider].default_model;
  for (const m of (p && p.models) || ["default"]) msel.append(h("option", { value: m === "default" ? "" : m }, m === "default" ? "Default" : m));
  if (defModel && ![...msel.options].some((o) => o.value === defModel)) msel.append(h("option", { value: defModel }, defModel));
  msel.value = prevModel != null ? prevModel : defModel || "";

  const note = $("#home-note");
  note.textContent = !p ? "" : !p.installed ? `${p.label} is not installed.` : !p.ready ? p.hint || "" : p.supports_approvals ? "You approve commands from this window." : `${p.label} runs without approval prompts; the mode sets its sandbox.`;

  const grid = $("#home-status");
  grid.textContent = "";
  for (const q of provs) {
    grid.append(
      h("div", { class: "status-card" },
        h("h3", {}, h("span", { class: "dot" + (q.ready ? " idle done" : q.installed ? " waiting" : "") }), q.label),
        h("div", { class: "muted" }, q.ready
          ? `${q.source === "api_key" ? "Using your API key" : "Using your " + (q.auth_method || "login")}${q.account ? " · " + q.account : ""}`
          : q.installed ? "Installed, not signed in" : "Not installed"),
        q.version ? h("div", { class: "muted mono small" }, q.version) : null,
        !q.installed ? h("div", {}, "Install: ", h("code", {}, q.install_command)) : !q.ready && q.source !== "api_key" ? h("div", {}, "Sign in: ", h("code", {}, q.login_command)) : null)
    );
  }
  for (const a of (S.detection && S.detection.desktop_apps) || []) {
    if (a.installed) grid.append(h("div", { class: "status-card" }, h("h3", {}, h("span", { class: "dot idle done" }), a.name), h("div", { class: "muted" }, a.note)));
  }
}

async function addWorkspaceFlow(after) {
  const home = (await api("/api/workspaces").catch(() => ({}))).home || "";
  openModal("Add a workspace folder", (body) => {
    const input = h("input", { type: "text", value: home ? home + "/" : "", placeholder: "/path/to/project", class: "mono", style: "width:100%" });
    const go = async () => {
      try {
        const r = await api("/api/workspaces", { method: "POST", body: { path: input.value.trim() } });
        await loadWorkspaces();
        closeModal();
        if (after) after(r.path);
      } catch (e) { toast(e.message, true); }
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    body.append(
      h("div", { class: "note" }, "Type the full path of a project folder on this computer. The agent works inside this folder."),
      input,
      h("div", { style: "display:flex;justify-content:flex-end" }, h("button", { class: "btn primary", onclick: go }, "Add folder"))
    );
    setTimeout(() => { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }, 0);
  });
}

async function startAgent() {
  const prompt = $("#home-prompt").value.trim();
  const workspace = $("#home-workspace").value;
  if (!workspace) return addWorkspaceFlow(() => { renderHome(); });
  if (!prompt) { $("#home-prompt").focus(); return toast("Describe the task first."); }
  const btn = $("#home-start");
  btn.disabled = true;
  try {
    const meta = await api("/api/conversations", {
      method: "POST",
      body: { workspace, provider: S.homeProvider, model: $("#home-model").value || null, mode: $("#home-mode").value, prompt },
    });
    $("#home-prompt").value = "";
    upsertConv(meta);
    openConv(meta.id);
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
  }
}

// ---------- conversation ----------
async function openConv(id) {
  if (S.stopStream) S.stopStream();
  S.current = id;
  S.events = [];
  S.lastSeq = 0;
  S.live = "";
  S.view = { kind: null, path: null };
  S.filesPath = "";
  $("#home").hidden = true;
  $("#conv").hidden = false;
  $("#timeline").textContent = "";
  try {
    const data = await api(`/api/conversations/${id}`);
    if (S.current !== id) return;
    S.meta = data.meta;
    S.events = data.events;
    S.lastSeq = data.events.length ? data.events[data.events.length - 1].seq : 0;
  } catch (e) {
    toast(e.message, true);
    return showHome();
  }
  renderConvHead();
  renderTimeline(true);
  renderPanel();
  connectStream(id);
  if (S.meta.unread) api(`/api/conversations/${id}`, { method: "PATCH", body: { unread: false } }).catch(() => {});
  renderList();
  setTimeout(() => $("#composer-input").focus(), 0);
}

function connectStream(id) {
  S.stopStream = streamSSE(`/api/conversations/${id}/stream?after=${S.lastSeq}`, (ev, data) => {
    if (S.current !== id) return;
    if (ev === "resync") return openConv(id);
    const env = JSON.parse(data);
    onEvent(env);
  }, () => {
    if (S.current === id) setTimeout(() => { if (S.current === id) connectStream(id); }, 1500);
  });
}

function onEvent(env) {
  if (env.kind === "text_delta") {
    S.live += env.text;
    renderLive();
    return;
  }
  if (env.seq && env.seq <= S.lastSeq) return;
  if (env.seq) S.lastSeq = env.seq;
  if (env.kind === "rate_limit") return;
  if (["assistant_text", "tool_call", "turn_complete", "error", "permission_request"].includes(env.kind)) S.live = "";
  S.events.push(env);
  renderTimeline(false);
  if (["plan", "file_changed", "turn_complete", "tool_result"].includes(env.kind)) renderPanelSoon();
}

function renderConvHead() {
  const m = S.meta;
  if (!m) return;
  $("#conv-title").textContent = m.title;
  $("#conv-status").className = "dot " + convState(m);
  $("#conv-provider").textContent = providerLabel(m.provider);
  $("#conv-ws").textContent = m.workspace;
  $("#conv-ws").title = m.workspace;
  $("#conv-mode").value = m.mode;
  const prov = ((S.detection && S.detection.providers) || []).find((p) => p.kind === m.provider);
  const ms = $("#conv-model");
  ms.textContent = "";
  const models = (prov && prov.models) || ["default"];
  for (const x of models) ms.append(h("option", { value: x === "default" ? "" : x }, x === "default" ? "Default model" : x));
  if (m.model && !models.includes(m.model)) ms.append(h("option", { value: m.model }, m.model));
  ms.value = m.model || "";
  $("#conv-archive").textContent = m.archived ? "Unarchive" : "Archive";
  const busy = m.status === "running" || m.status === "waiting";
  $("#stop").hidden = !busy;
  const banner = $("#composer-banner");
  if (m.status === "waiting") {
    banner.hidden = false;
    banner.textContent = `${providerLabel(m.provider)} is waiting for your approval above.`;
  } else if (busy && m.provider !== "claude") {
    banner.hidden = false;
    banner.textContent = `${providerLabel(m.provider)} is working. You can send the next message when it finishes.`;
  } else banner.hidden = true;
  $("#send").disabled = busy && m.provider !== "claude";
  $("#composer-input").placeholder = busy && m.provider === "claude" ? "Queue a message for when the agent is ready" : "Reply, or give the agent a follow-up task";
}

function renderLive() {
  let el = $("#live-text");
  const tl = $("#timeline .tl");
  if (!tl) return;
  if (!S.live) { if (el) el.remove(); return; }
  if (!el) {
    el = h("div", { id: "live-text", class: "msg-assistant md streaming" });
    const working = $("#working");
    tl.insertBefore(el, working || null);
  }
  el.innerHTML = md(S.live);
  stickToBottom();
}

let atBottom = true;
$("#timeline").addEventListener("scroll", (e) => {
  const t = e.target;
  atBottom = t.scrollHeight - t.scrollTop - t.clientHeight < 80;
});
function stickToBottom(force) {
  const t = $("#timeline");
  if (force || atBottom) t.scrollTop = t.scrollHeight;
}

/** Build the timeline from all events. Cheap enough to redo per event. */
function renderTimeline(force) {
  const t = $("#timeline");
  const openCards = new Set([...t.querySelectorAll(".card.open[data-key]")].map((c) => c.dataset.key));
  const tl = h("div", { class: "tl" });
  const results = new Map();
  const resolved = new Map();
  for (const e of S.events) {
    if (e.kind === "tool_result") results.set(e.id, e);
    if (e.kind === "permission_resolved") resolved.set(e.request_id, e);
  }
  let filesThisTurn = [];
  const flushFiles = () => {
    if (!filesThisTurn.length) return;
    const uniq = [...new Map(filesThisTurn.map((f) => [f.path, f])).values()];
    tl.append(h("div", { class: "chip-row" }, uniq.map((f) => h("button", { class: "chip", title: "Show the change", onclick: () => showDiff(f.path) }, h("b", {}, "Edited"), base(f.path)))));
    filesThisTurn = [];
  };
  for (const e of S.events) {
    switch (e.kind) {
      case "user_message":
        flushFiles();
        tl.append(h("div", { class: "msg-user" }, e.text));
        break;
      case "assistant_text":
        tl.append(h("div", { class: "msg-assistant md", html: md(e.text) }));
        break;
      case "thinking": {
        const key = "think-" + e.seq;
        tl.append(h("div", { class: "card thinking" + (openCards.has(key) ? " open" : ""), "data-key": key },
          h("div", { class: "card-head", onclick: toggleCard }, icon("think"), h("span", { class: "name" }, "Thought"), h("span", { class: "title" }, e.text.split("\n")[0])),
          h("div", { class: "card-body" }, e.text)));
        break;
      }
      case "tool_call": {
        if (e.name === "TodoWrite") {
          tl.append(h("div", { class: "plan-inline" }, icon("list"), "Updated the task list"));
          break;
        }
        const r = results.get(e.id);
        const key = "tool-" + e.id;
        const state = !r
          ? (S.meta && (S.meta.status === "running" || S.meta.status === "waiting") ? h("span", { class: "spin", title: "Running" }) : h("span", { class: "muted" }, "—"))
          : r.is_error ? h("span", { class: "bad-text" }, "Failed") : h("span", { class: "ok-text" }, "✓");
        const inputText = e.input && typeof e.input === "object" && e.input.command ? e.input.command : JSON.stringify(e.input, null, 2);
        tl.append(h("div", { class: "card" + (openCards.has(key) ? " open" : ""), "data-key": key },
          h("div", { class: "card-head", onclick: toggleCard }, icon(toolIcon(e.name)), h("span", { class: "name" }, e.name), h("span", { class: "title" }, e.title || ""), h("span", { class: "state" }, state)),
          h("div", { class: "card-body" },
            h("div", { class: "label" }, "Input"), h("pre", {}, inputText),
            r ? [h("div", { class: "label" }, r.is_error ? "Error" : "Output"), h("pre", {}, (r.output || "(no output)").slice(0, 30000))] : null)));
        break;
      }
      case "permission_request": {
        const res = resolved.get(e.request_id);
        if (res) {
          tl.append(h("div", { class: "card approval resolved" }, h("h4", {}, res.allow ? "✓ Allowed" : "✕ Denied", " ", h("span", { class: "mono" }, e.tool_name), " ", h("span", { class: "muted" }, e.description || ""))));
        } else {
          const live = S.meta && S.meta.status !== "idle" && S.meta.status !== "error";
          const preview = e.input && e.input.command ? e.input.command : e.input && e.input.file_path ? e.input.file_path + (e.input.content ? "\n\n" + String(e.input.content).slice(0, 3000) : e.input.new_string ? "\n\n" + String(e.input.new_string).slice(0, 3000) : "") : JSON.stringify(e.input, null, 2);
          tl.append(h("div", { class: "card approval" },
            h("h4", {}, icon(toolIcon(e.tool_name)), `${providerLabel(S.meta && S.meta.provider)} wants to use ${e.tool_name}`),
            e.description ? h("div", { class: "small muted" }, e.description) : null,
            h("pre", {}, preview),
            live
              ? h("div", { class: "actions" },
                  h("button", { class: "btn ok small", onclick: () => decide(e.request_id, true, false) }, "Allow"),
                  h("button", { class: "btn small", onclick: () => decide(e.request_id, true, true), title: `Allow ${e.tool_name} for the rest of this conversation` }, `Always allow ${e.tool_name}`),
                  h("button", { class: "btn danger small", onclick: () => decide(e.request_id, false, false) }, "Deny"))
              : h("div", { class: "small muted" }, "This request expired when the agent stopped.")));
        }
        break;
      }
      case "permission_resolved":
        if (e.auto) {
          /* auto-approvals are quiet */
        }
        break;
      case "plan":
        break;
      case "file_changed":
        filesThisTurn.push(e);
        break;
      case "turn_complete": {
        flushFiles();
        const bits = [];
        if (e.duration_ms) bits.push((e.duration_ms / 1000).toFixed(1) + "s");
        if (e.input_tokens || e.output_tokens) bits.push(`${fmtN(e.input_tokens)} in · ${fmtN(e.output_tokens)} out`);
        if (e.cost_usd != null && S.meta && providerSourceIsKey(S.meta.provider)) bits.push("$" + e.cost_usd.toFixed(4));
        tl.append(h("div", { class: "turn-foot" }, h("span", {}, e.is_error ? "Ended with an error" : "Done"), bits.map((b) => h("span", {}, b))));
        break;
      }
      case "error":
        tl.append(h("div", { class: "error-card" }, e.message));
        break;
      case "notice":
        tl.append(h("div", { class: "notice" }, e.text));
        break;
      case "session_started":
        break;
    }
  }
  flushFiles();
  if (S.meta && (S.meta.status === "running") && !S.live) {
    tl.append(h("div", { id: "working", class: "working" }, h("span", { class: "spin" }), "Working…"));
  }
  if (!S.events.length) tl.append(h("div", { class: "notice" }, "Starting…"));
  t.textContent = "";
  t.append(tl);
  if (S.live) renderLive();
  stickToBottom(force);
}
const fmtN = (n) => (n == null ? "?" : n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));
function providerSourceIsKey(kind) {
  const p = S.settings && S.settings.providers && S.settings.providers[kind];
  return p && p.source === "api_key";
}
function toggleCard(e) {
  e.currentTarget.parentElement.classList.toggle("open");
}

async function decide(requestId, allow, always) {
  try {
    await api(`/api/conversations/${S.current}/permissions/${encodeURIComponent(requestId)}`, { method: "POST", body: { allow, always } });
  } catch (e) {
    toast(e.message, true);
  }
}

async function sendMessage() {
  const input = $("#composer-input");
  const text = input.value.trim();
  if (!text || !S.current) return;
  input.value = "";
  autosize(input);
  try {
    await api(`/api/conversations/${S.current}/messages`, { method: "POST", body: { text } });
  } catch (e) {
    input.value = text;
    toast(e.message, true);
  }
}

// ---------- side panel ----------
let panelTimer = null;
function renderPanelSoon() {
  clearTimeout(panelTimer);
  panelTimer = setTimeout(renderPanel, 250);
}

async function renderPanel() {
  const body = $("#panel-body");
  for (const t of document.querySelectorAll(".tab")) t.classList.toggle("active", t.dataset.tab === S.panelTab);
  if (!S.meta) {
    body.textContent = "";
    body.append(h("div", { class: "empty" }, "Open an agent to see its task list, its changes and the workspace files."));
    return;
  }
  if (S.panelTab === "task") return renderTaskTab(body);
  if (S.panelTab === "changes") return renderChangesTab(body);
  return renderFilesTab(body);
}

function renderTaskTab(body) {
  body.textContent = "";
  const plan = [...S.events].reverse().find((e) => e.kind === "plan");
  const sec = h("div", { class: "panel-section" }, h("h3", {}, "Task list"));
  if (plan && plan.items.length) {
    const done = plan.items.filter((i) => i.status === "completed").length;
    sec.firstChild.append(h("span", {}, `${done}/${plan.items.length}`));
    sec.append(h("ul", { class: "plan-list" }, plan.items.map((i) => h("li", { class: i.status }, h("span", { class: "check" }, i.status === "completed" ? "✓" : ""), h("span", {}, i.text)))));
  } else sec.append(h("div", { class: "empty" }, "The agent has not made a task list yet. Agents usually make one for multi-step work."));
  body.append(sec);

  const files = new Map();
  for (const e of S.events) if (e.kind === "file_changed") files.set(e.path, e);
  const fsec = h("div", { class: "panel-section" }, h("h3", {}, "Files changed by this agent", h("span", {}, files.size || "")));
  if (files.size) for (const f of files.values()) fsec.append(fileRow(f.path, f.change, () => showDiff(f.path)));
  else fsec.append(h("div", { class: "empty" }, "No file changes yet."));
  body.append(fsec);

  const m = S.meta;
  const info = h("div", { class: "panel-section" }, h("h3", {}, "Details"));
  const row = (k, v) => h("div", { class: "small", style: "display:flex;justify-content:space-between;gap:10px;padding:2px 0" }, h("span", { class: "muted" }, k), h("span", { class: "mono", style: "overflow:hidden;text-overflow:ellipsis;white-space:nowrap" }, v));
  info.append(
    row("Agent", providerLabel(m.provider)),
    row("Mode", modeLabel(m.mode)),
    row("Model", m.model || "default"),
    row("Turns", m.turns),
    row("Session", m.session_id ? m.session_id.slice(0, 13) + "…" : "—"),
    m.always_allow.length ? row("Always allowed", m.always_allow.join(", ")) : null
  );
  body.append(info);
  if (S.view.kind) body.append(viewerBox());
}

function fileRow(path, status, onclick) {
  const letter = { added: "A", deleted: "D", renamed: "R", modified: "M", edit: "M", update: "M", add: "A", delete: "D" }[status] || "M";
  return h("div", { class: "file-row", onclick, title: path }, h("span", { class: "st " + status }, letter), h("span", { class: "n" }, path));
}

async function renderChangesTab(body) {
  const ws = S.meta.workspace;
  body.textContent = "";
  body.append(h("div", { class: "empty" }, "Loading…"));
  let st;
  try { st = await api(`/api/git/status?workspace=${encodeURIComponent(ws)}`); } catch (e) { body.textContent = ""; body.append(h("div", { class: "empty" }, e.message)); return; }
  if (S.panelTab !== "changes") return;
  body.textContent = "";
  const sec = h("div", { class: "panel-section" }, h("h3", {}, st.is_repo ? `Git changes${st.branch ? " · " + st.branch : ""}` : "Changes", h("button", { class: "btn ghost small", onclick: renderPanel }, "Refresh")));
  if (!st.is_repo) sec.append(h("div", { class: "empty" }, "This folder is not a Git repository, so Orbit can only show the files agents reported (see Task)."));
  else if (!st.changes.length) sec.append(h("div", { class: "empty" }, "Working tree is clean."));
  for (const c of st.changes) sec.append(fileRow(c.path, c.status, () => showDiff(c.path)));
  body.append(sec);
  if (S.view.kind) body.append(viewerBox());
}

async function renderFilesTab(body) {
  const ws = S.meta.workspace;
  const path = S.filesPath;
  body.textContent = "";
  let entries;
  try { entries = await api(`/api/fs/list?workspace=${encodeURIComponent(ws)}&path=${encodeURIComponent(path)}`); } catch (e) { body.append(h("div", { class: "empty" }, e.message)); return; }
  if (S.panelTab !== "files") return;
  body.textContent = "";
  const crumbs = h("div", { class: "crumbs" }, h("a", { onclick: () => { S.filesPath = ""; renderPanel(); } }, base(ws)));
  let acc = "";
  for (const part of path.split("/").filter(Boolean)) {
    acc = acc ? acc + "/" + part : part;
    const target = acc;
    crumbs.append(" / ", h("a", { onclick: () => { S.filesPath = target; renderPanel(); } }, part));
  }
  body.append(crumbs);
  if (!entries.length) body.append(h("div", { class: "empty" }, "Empty folder."));
  for (const e of entries) {
    body.append(h("div", { class: "file-row", onclick: () => { if (e.dir) { S.filesPath = e.path; renderPanel(); } else showFile(e.path); } },
      icon(e.dir ? "list" : "file"), h("span", { class: "n", style: "direction:ltr" }, e.name + (e.dir ? "/" : ""))));
  }
  if (S.view.kind) body.append(viewerBox());
}

function viewerBox() {
  const box = h("div", { class: "viewer" },
    h("div", { class: "viewer-head" }, h("span", { style: "overflow:hidden;text-overflow:ellipsis;white-space:nowrap" }, (S.view.kind === "diff" ? "Diff · " : "") + S.view.path),
      h("button", { class: "btn ghost small", onclick: () => { S.view = { kind: null }; renderPanel(); } }, "Close")));
  const pre = h("pre");
  if (S.view.loading) pre.append(h("span", { class: "ln meta" }, "Loading…"));
  else if (S.view.kind === "diff") {
    const lines = (S.view.text || "").split("\n");
    if (!S.view.text.trim()) pre.append(h("span", { class: "ln meta" }, "No differences."));
    for (const l of lines) {
      const cls = l.startsWith("+++") || l.startsWith("---") || l.startsWith("diff ") || l.startsWith("index ") ? "meta" : l.startsWith("@@") ? "hunk" : l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : "";
      pre.append(h("span", { class: "ln " + cls }, l || " "));
    }
  } else {
    if (S.view.binary) pre.append(h("span", { class: "ln meta" }, "Binary file."));
    else (S.view.text || "").split("\n").forEach((l) => pre.append(h("span", { class: "ln" }, l || " ")));
    if (S.view.truncated) pre.append(h("span", { class: "ln meta" }, "… file truncated at 1 MB"));
  }
  box.append(pre);
  return box;
}

async function showDiff(path) {
  if (!S.meta) return;
  if (S.panelTab === "files") S.panelTab = "changes";
  S.view = { kind: "diff", path, loading: true };
  ensurePanel();
  renderPanel();
  try {
    const r = await api(`/api/git/diff?workspace=${encodeURIComponent(S.meta.workspace)}&path=${encodeURIComponent(path)}`);
    S.view = { kind: "diff", path: r.path, text: r.diff };
  } catch (e) {
    S.view = { kind: "diff", path, text: "" };
    toast(e.message, true);
  }
  renderPanel();
}

async function showFile(path) {
  S.view = { kind: "file", path, loading: true };
  renderPanel();
  try {
    const r = await api(`/api/fs/file?workspace=${encodeURIComponent(S.meta.workspace)}&path=${encodeURIComponent(path)}`);
    S.view = { kind: "file", path, text: r.content, binary: r.binary, truncated: r.truncated };
  } catch (e) {
    toast(e.message, true);
    S.view = { kind: null };
  }
  renderPanel();
}

function ensurePanel() {
  const app = $("#app");
  app.classList.remove("panel-hidden");
  if (window.innerWidth <= 1100) app.classList.add("panel-open");
}

// ---------- settings ----------
function openModal(title, build) {
  $("#modal-title").textContent = title;
  const body = $("#modal-body");
  body.textContent = "";
  build(body);
  $("#modal").hidden = false;
}
function closeModal() { $("#modal").hidden = true; }

async function openSettings() {
  await Promise.all([loadSettings(), loadProviders(false)]);
  openModal("Settings", (body) => {
    body.append(h("div", { class: "note" }, "Orbit runs each agent's own command-line tool and uses the sign-in that tool already has on this computer. It never reads or copies those sign-in tokens. An API key is only used for a provider you switch to API key below; keys are kept in Orbit's settings file, readable only by you."));
    for (const p of S.detection.providers) body.append(providerCard(p));
    for (const a of S.detection.desktop_apps) if (a.installed) body.append(h("div", { class: "note" }, h("b", {}, a.name + " detected. "), a.note));
    body.append(h("div", { style: "display:flex;justify-content:space-between;align-items:center" },
      h("span", { class: "small muted" }, "Settings apply to the next message each agent receives."),
      h("button", { class: "btn small", onclick: async () => { await loadProviders(true); openSettings(); } }, "Check again")));
  });
}

function providerCard(p) {
  const ps = (S.settings && S.settings.providers[p.kind]) || {};
  let source = ps.source || "subscription";
  const keyInput = h("input", { type: "password", placeholder: ps.has_api_key ? "A key is saved. Type to replace it." : keyPlaceholder(p.kind), autocomplete: "off", spellcheck: "false" });
  const binInput = h("input", { type: "text", class: "mono", placeholder: "Found automatically", value: ps.binary || "" });
  const modelInput = h("input", { type: "text", class: "mono", placeholder: "default", value: ps.default_model || "" });
  const radios = h("div", { class: "radio-row" });
  const drawRadios = () => {
    radios.textContent = "";
    radios.append(
      h("div", { class: "radio" + (source === "subscription" ? " active" : ""), onclick: () => { source = "subscription"; drawRadios(); } },
        h("div", {}, "Use my sign-in", h("small", {}, p.logged_in ? `${p.auth_method || "Signed in"}${p.account ? " · " + p.account : ""}` : `Not signed in. Run ${p.login_command} once.`))),
      h("div", { class: "radio" + (source === "api_key" ? " active" : ""), onclick: () => { source = "api_key"; drawRadios(); } },
        h("div", {}, "Use an API key", h("small", {}, ps.has_api_key ? "Key saved" : "Billed to your API account")))
    );
    keyRow.hidden = source !== "api_key";
  };
  const keyRow = h("div", { class: "key-row" }, keyInput,
    ps.has_api_key ? h("button", { class: "btn small", onclick: () => save({ api_key: "" }) }, "Remove key") : null);
  drawRadios();
  const save = async (extra = {}) => {
    const upd = { source, binary: binInput.value, default_model: modelInput.value, ...extra };
    if (keyInput.value.trim() && extra.api_key === undefined) upd.api_key = keyInput.value.trim();
    try {
      S.settings = await api("/api/settings", { method: "PUT", body: { providers: { [p.kind]: upd } } });
      await loadProviders(false);
      toast(`${p.label} settings saved.`);
      openSettings();
      renderHome();
    } catch (e) { toast(e.message, true); }
  };
  return h("div", { class: "prov-card" },
    h("h3", {}, h("span", { class: "dot" + (p.ready ? " idle done" : p.installed ? " waiting" : "") }), p.label, p.version ? h("span", { class: "tag mono" }, p.version) : null),
    h("div", { class: "meta" },
      p.binary ? h("span", { class: "mono" }, p.binary) : h("span", {}, "Not found. Install with: ", h("code", { class: "mono" }, p.install_command)),
      p.hint && !p.ready && p.installed ? h("span", { style: "color:var(--warn)" }, p.hint) : null,
      p.supports_approvals ? h("span", {}, "Tool approvals appear in Orbit.") : h("span", {}, "Runs without approval prompts; the mode sets its sandbox.")),
    radios,
    keyRow,
    h("div", { class: "launcher-row two" },
      h("label", { class: "field" }, h("span", {}, "Path to the CLI (optional)"), binInput),
      h("label", { class: "field" }, h("span", {}, "Default model"), modelInput)),
    h("div", { style: "display:flex;justify-content:flex-end" }, h("button", { class: "btn primary small", onclick: () => save() }, "Save"))
  );
}
const keyPlaceholder = (k) => ({ claude: "sk-ant-…", codex: "sk-…", gemini: "AIza…" }[k] || "API key");

// ---------- data loading ----------
async function loadProviders(refresh) {
  try {
    S.detection = await api(refresh ? "/api/providers/refresh" : "/api/providers", { method: refresh ? "POST" : "GET" });
  } catch (e) { toast(e.message, true); }
  renderFoot();
  if (!S.current) renderHome();
}
async function loadSettings() {
  try { S.settings = await api("/api/settings"); } catch (_) { /* shown elsewhere */ }
}
async function loadWorkspaces() {
  try { S.workspaces = (await api("/api/workspaces")).workspaces; } catch (_) { /* ignore */ }
  if (!S.current) renderHome();
}
async function loadConvs() {
  try { S.convs = await api("/api/conversations"); } catch (e) { toast(e.message, true); }
  renderList();
}
function upsertConv(meta) {
  const i = S.convs.findIndex((c) => c.id === meta.id);
  if (i >= 0) S.convs[i] = meta; else S.convs.unshift(meta);
  S.convs.sort((a, b) => b.updated_at - a.updated_at);
}

function connectInbox() {
  streamSSE("/api/inbox/stream", (ev, data) => {
    if (ev === "resync") return loadConvs();
    const msg = JSON.parse(data);
    if (msg.type === "conversation") {
      const wasWaiting = (S.convs.find((c) => c.id === msg.meta.id) || {}).status;
      upsertConv(msg.meta);
      if (msg.meta.id === S.current) {
        const prev = S.meta && S.meta.status;
        S.meta = msg.meta;
        renderConvHead();
        if (prev !== msg.meta.status) renderTimeline(false);
        if (msg.meta.unread && document.hasFocus()) api(`/api/conversations/${msg.meta.id}`, { method: "PATCH", body: { unread: false } }).catch(() => {});
      } else if (msg.meta.status === "waiting" && wasWaiting !== "waiting") {
        toast(`“${msg.meta.title}” needs your approval.`);
      }
      renderList();
    } else if (msg.type === "usage") {
      S.usage = msg.usage;
      renderFoot();
    } else if (msg.type === "deleted") {
      S.convs = S.convs.filter((c) => c.id !== msg.id);
      if (S.current === msg.id) showHome();
      renderList();
    }
  }, () => setTimeout(connectInbox, 2000));
}

// ---------- wiring ----------
function autosize(t) {
  t.style.height = "auto";
  t.style.height = Math.min(240, t.scrollHeight) + "px";
}

function wire() {
  $("#new-agent").onclick = showHome;
  $("#home-start").onclick = startAgent;
  $("#home-add-ws").onclick = () => addWorkspaceFlow((p) => { renderHome(); $("#home-workspace").value = p; });
  $("#home-prompt").addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); startAgent(); } });
  $("#search").addEventListener("input", (e) => { S.query = e.target.value; renderList(); });
  for (const f of document.querySelectorAll(".filter")) f.onclick = () => {
    S.filter = f.dataset.filter;
    for (const x of document.querySelectorAll(".filter")) x.classList.toggle("active", x === f);
    renderList();
  };
  for (const t of document.querySelectorAll(".tab")) t.onclick = () => { S.panelTab = t.dataset.tab; renderPanel(); };
  const input = $("#composer-input");
  input.addEventListener("input", () => autosize(input));
  input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage(); } });
  $("#send").onclick = sendMessage;
  $("#stop").onclick = () => api(`/api/conversations/${S.current}/interrupt`, { method: "POST" }).catch((e) => toast(e.message, true));
  $("#conv-mode").onchange = (e) => patchConv({ mode: e.target.value });
  $("#conv-model").onchange = (e) => patchConv({ model: e.target.value });
  $("#conv-archive").onclick = () => patchConv({ archived: !S.meta.archived });
  $("#conv-delete").onclick = async () => {
    if (!confirm(`Delete “${S.meta.title}” and its history? This cannot be undone.`)) return;
    try { await api(`/api/conversations/${S.current}`, { method: "DELETE" }); } catch (e) { toast(e.message, true); }
  };
  $("#conv-title").ondblclick = () => {
    const t = prompt("Rename this agent", S.meta.title);
    if (t && t.trim()) patchConv({ title: t.trim() });
  };
  $("#toggle-panel").onclick = togglePanel;
  $("#open-settings").onclick = openSettings;
  $("#modal-close").onclick = closeModal;
  $("#modal").addEventListener("click", (e) => { if (e.target.id === "modal") closeModal(); });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !$("#modal").hidden) closeModal();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") { e.preventDefault(); togglePanel(); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n" && !e.shiftKey) { e.preventDefault(); showHome(); }
  });
  window.addEventListener("focus", () => {
    if (S.current && S.meta && S.meta.unread) api(`/api/conversations/${S.current}`, { method: "PATCH", body: { unread: false } }).catch(() => {});
  });
  setInterval(renderList, 30000);
}

function togglePanel() {
  const app = $("#app");
  if (window.innerWidth <= 1100) app.classList.toggle("panel-open");
  else app.classList.toggle("panel-hidden");
}

async function patchConv(body) {
  try {
    const m = await api(`/api/conversations/${S.current}`, { method: "PATCH", body });
    S.meta = m;
    upsertConv(m);
    renderConvHead();
    renderList();
    renderPanel();
  } catch (e) { toast(e.message, true); }
}

async function main() {
  wire();
  if (!token()) {
    document.body.innerHTML = '<div style="padding:40px;font:15px system-ui;color:#e7e9ee;background:#0c0e12;height:100vh">Open Orbit with the link it printed in the terminal (it contains an access token).</div>';
    return;
  }
  try {
    await api("/api/settings").then((s) => (S.settings = s));
  } catch (e) {
    document.body.innerHTML = "";
    document.body.append(h("div", { style: "padding:40px;font:15px system-ui;color:#e7e9ee;background:#0c0e12;height:100vh" }, e.message));
    return;
  }
  showHome();
  await Promise.all([loadWorkspaces(), loadConvs(), api("/api/usage").then((u) => (S.usage = u)).catch(() => {})]);
  renderFoot();
  connectInbox();
  await loadProviders(false);
}
main();
