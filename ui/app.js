// Supergravity UI. Plain JavaScript, no build step, no network access beyond Supergravity itself.
"use strict";

/* =====================================================================
   Token & API
   ===================================================================== */
const TOKEN_KEY = "supergravity-token";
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
    headers: { "x-supergravity-token": token(), ...(opts.body ? { "content-type": "application/json" } : {}) },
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
      const res = await fetch(path, { headers: { "x-supergravity-token": token() }, signal: ctrl.signal });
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

/* =====================================================================
   Small helpers
   ===================================================================== */
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const MOD = isMac ? "⌘" : "Ctrl";

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "style") el.style.cssText = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "html") el.innerHTML = v; // only ever given escaped/sanitized markup
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const base = (p) => (p || "").split(/[\\/]/).filter(Boolean).pop() || p || "";
const dirOf = (p) => { const parts = (p || "").split("/"); parts.pop(); return parts.length ? parts.join("/") + "/" : ""; };
const plural = (n, one, many) => `${n} ${n === 1 ? one : many || one + "s"}`;
const fmtN = (n) => (n == null ? "?" : n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));
const providerLabel = (k) => ({ claude: "Claude Code", codex: "Codex", gemini: "Gemini CLI" }[k] || k);
const MODES = {
  plan: { label: "Plan", icon: "eye", desc: "Read-only. The agent looks and proposes, nothing changes." },
  ask: { label: "Ask", icon: "help", desc: "Every edit and command waits for your approval." },
  auto_edit: { label: "Auto-edit", icon: "pen", desc: "File edits go through. Commands ask first." },
  autopilot: { label: "Autopilot", icon: "zap", desc: "Nothing asks. Use in a folder you can throw away." },
};
const CODEX_MODE = { plan: "Read-only sandbox", ask: "Workspace-write sandbox", auto_edit: "Workspace-write sandbox", autopilot: "No sandbox, no approvals" };
const GEMINI_MODE = { plan: "Plan approval mode", ask: "Tools needing approval are refused", auto_edit: "Edits allowed", autopilot: "YOLO: everything allowed" };
const modeLabel = (m) => (MODES[m] || { label: m }).label;

function ago(ms) {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 45) return "now";
  if (s < 3600) return Math.max(1, Math.round(s / 60)) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  if (s < 86400 * 7) return Math.floor(s / 86400) + "d";
  return new Date(ms).toLocaleDateString([], { month: "short", day: "numeric" });
}
function agoLong(ms) {
  const a = ago(ms);
  if (a === "now") return "Just now";
  if (/\d+[mhd]$/.test(a)) return a.replace("m", " min").replace("h", " hr").replace("d", (a === "1d" ? " day" : " days")) + " ago";
  return a;
}
function untilText(epochSec) {
  const s = epochSec - Date.now() / 1000;
  if (s <= 0) return "soon";
  const hrs = Math.floor(s / 3600), mins = Math.round((s % 3600) / 60);
  if (hrs >= 24) return new Date(epochSec * 1000).toLocaleDateString([], { weekday: "short", hour: "numeric", minute: "2-digit" });
  return hrs ? `${hrs}h ${mins}m` : `${mins}m`;
}

const FOLDER_COLORS = ["#3f7bff", "#8b6cff", "#e3b341", "#2db3a3", "#d06aa4", "#7c8597", "#41bf72", "#e0883c"];
function folderColor(path) {
  let x = 0;
  for (const c of path || "") x = (x * 31 + c.charCodeAt(0)) >>> 0;
  return FOLDER_COLORS[x % FOLDER_COLORS.length];
}
const folder = (path) => h("span", { class: "folder", style: `--fc:${folderColor(path)}` });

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

/* =====================================================================
   Icons (24px grid, 1.7px stroke)
   ===================================================================== */
const ICONS = {
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/>',
  sparkle: '<path d="M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6"/><path d="M17.9 3.6a2 2 0 0 1 2.8 2.8L12.6 14.5 9 15.5l1-3.6z"/>',
  layers: '<path d="m12 3 9 4.8-9 4.8-9-4.8z"/><path d="m3 12.2 9 4.8 9-4.8"/><path d="m3 16.6 9 4.8 9-4.8"/>',
  inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.8 4H7.2a2 2 0 0 0-1.7 1.1z"/>',
  archive: '<rect x="2.5" y="3.5" width="19" height="5" rx="1.2"/><path d="M4.5 8.5V19a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V8.5"/><path d="M10 12.5h4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  chevrons: '<path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/>',
  "chevron-down": '<path d="m6 9 6 6 6-6"/>',
  "chevron-right": '<path d="m9 6 6 6-6 6"/>',
  home: '<path d="M3.5 10.2 12 3.5l8.5 6.7V19.5a1 1 0 0 1-1 1H15v-6h-6v6H4.5a1 1 0 0 1-1-1z"/>',
  folder: '<path d="M3 7.2A2.2 2.2 0 0 1 5.2 5H9l2.2 2.2h7.6A2.2 2.2 0 0 1 21 9.4v7.4a2.2 2.2 0 0 1-2.2 2.2H5.2A2.2 2.2 0 0 1 3 16.8z"/>',
  cpu: '<rect x="5" y="5" width="14" height="14" rx="2.5"/><rect x="9" y="9" width="6" height="6" rx="1"/><path d="M9.5 2v3M14.5 2v3M9.5 19v3M14.5 19v3M2 9.5h3M2 14.5h3M19 9.5h3M19 14.5h3"/>',
  shield: '<path d="M12 3 4.5 6v5.6c0 4.6 3.2 8.4 7.5 9.4 4.3-1 7.5-4.8 7.5-9.4V6z"/>',
  eye: '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.3 9.2a2.8 2.8 0 0 1 5.4 1c0 1.9-2.7 2.6-2.7 2.6"/><path d="M12 16.6h.01"/>',
  pen: '<path d="M12 20h8.5"/><path d="M16.4 3.6a2.1 2.1 0 0 1 3 3L7.2 18.8 3.5 19.8l1-3.7z"/>',
  zap: '<path d="M13 2.5 4 13.5h7.5l-1 8 9-11H12z"/>',
  "arrow-up": '<path d="M12 19V5.5"/><path d="m5.5 12 6.5-6.5 6.5 6.5"/>',
  refresh: '<path d="M20.5 12a8.5 8.5 0 1 1-2.5-6"/><path d="M20.5 3.5V8H16"/>',
  trash: '<path d="M3.5 6.5h17"/><path d="M9 6.5V4.8c0-.7.6-1.3 1.3-1.3h3.4c.7 0 1.3.6 1.3 1.3v1.7"/><path d="M18.5 6.5 17.7 19a2 2 0 0 1-2 1.9H8.3a2 2 0 0 1-2-1.9L5.5 6.5"/>',
  "panel-right": '<rect x="3" y="3.5" width="18" height="17" rx="2.5"/><path d="M15 3.5v17"/>',
  x: '<path d="M17.5 6.5 6.5 17.5M6.5 6.5l11 11"/>',
  check: '<path d="M20 6.5 9.2 17.3 4 12.1"/>',
  terminal: '<rect x="2.5" y="4" width="19" height="16" rx="2.5"/><path d="m7 9.5 3 2.5-3 2.5M12.5 15h4.5"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.6 2.7 2.6 15.3 0 18M12 3c-2.6 2.7-2.6 15.3 0 18"/>',
  list: '<path d="m3.5 7 2 2 3.5-3.5M3.5 16l2 2 3.5-3.5M12.5 7.5h8M12.5 16.5h8"/>',
  bot: '<rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 8V4.5M9 4.5h6M9 13.5v1M15 13.5v1"/>',
  tool: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z"/>',
  bulb: '<path d="M9 18h6M10 21.5h4"/><path d="M12 2.5a6.5 6.5 0 0 0-3.8 11.8c.5.4.8 1 .8 1.6V16h6v-.1c0-.6.3-1.2.8-1.6A6.5 6.5 0 0 0 12 2.5z"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 16.5V11.5M12 7.8h.01"/>',
  alert: '<path d="M10.3 4 2.1 18a2 2 0 0 0 1.7 3h16.4a2 2 0 0 0 1.7-3L13.7 4a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4M12 17h.01"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/>',
  copy: '<rect x="9" y="9" width="12" height="12" rx="2.2"/><path d="M5 15H4.2A1.2 1.2 0 0 1 3 13.8V4.2A1.2 1.2 0 0 1 4.2 3h9.6A1.2 1.2 0 0 1 15 4.2V5"/>',
  battery: '<path d="M14.5 6.5h2A2.5 2.5 0 0 1 19 9v6a2.5 2.5 0 0 1-2.5 2.5h-2M7.5 17.5h-2A2.5 2.5 0 0 1 3 15V9a2.5 2.5 0 0 1 2.5-2.5h1"/><path d="m11.5 6.5-2.5 5.5h4.5l-2.5 5.5"/><path d="M22 10.5v3"/>',
  key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.7 12.3 9.3-9.3M16.5 6.5l3 3M14 9l2.5 2.5"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4.5 20.5a7.5 7.5 0 0 1 15 0"/>',
  download: '<path d="M12 3.5v12M7 10.5l5 5 5-5M4.5 20.5h15"/>',
  activity: '<path d="M21.5 12h-4l-3 8.5-5-17-3 8.5h-4"/>',
  "circle-check": '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.2 2.4 2.4 4.6-4.9"/>',
  bell: '<path d="M6 8.5a6 6 0 0 1 12 0c0 6.5 2.8 8.5 2.8 8.5H3.2S6 15 6 8.5"/><path d="M10.2 20.5a2 2 0 0 0 3.6 0"/>',
  branch: '<path d="M6 3.5v11"/><circle cx="18" cy="6.5" r="2.5"/><circle cx="6" cy="17.5" r="2.5"/><path d="M18 9a8.5 8.5 0 0 1-8.5 8.5"/>',
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  "arrow-right": '<path d="M5 12h14M13 6l6 6-6 6"/>',
  message: '<path d="M20.5 14.5a2 2 0 0 1-2 2H8l-4.5 4V5.5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2z"/>',
  ban: '<circle cx="12" cy="12" r="9"/><path d="m5.7 5.7 12.6 12.6"/>',
  laptop: '<rect x="4" y="4.5" width="16" height="11" rx="2"/><path d="M2 19.5h20"/>',
  lock: '<rect x="4.5" y="10.5" width="15" height="10" rx="2.2"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/>',
  grip: '<circle cx="9" cy="6" r="1.1"/><circle cx="15" cy="6" r="1.1"/><circle cx="9" cy="12" r="1.1"/><circle cx="15" cy="12" r="1.1"/><circle cx="9" cy="18" r="1.1"/><circle cx="15" cy="18" r="1.1"/>',
  diff: '<path d="M12 3.5v10M7 8.5h10M7 19.5h10"/>',
  folderOpen: '<path d="M3.5 18.5V6.2A1.7 1.7 0 0 1 5.2 4.5H9l2 2h6.8a1.7 1.7 0 0 1 1.7 1.7V10"/><path d="M3.5 18.5 6 11.6A1.7 1.7 0 0 1 7.6 10.5h13.1l-2.8 8H3.5z"/>',
};
function icon(name, cls = "") {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 24 24");
  s.setAttribute("fill", "none");
  s.setAttribute("stroke", "currentColor");
  s.setAttribute("stroke-width", name === "arrow-up" ? "2.3" : "1.7");
  s.setAttribute("stroke-linecap", "round");
  s.setAttribute("stroke-linejoin", "round");
  s.setAttribute("aria-hidden", "true");
  s.setAttribute("class", ("ic " + cls).trim());
  s.innerHTML = ICONS[name] || ICONS.tool;
  if (name === "grip") s.setAttribute("fill", "currentColor");
  return s;
}
function hydrateIcons(root = document) {
  for (const el of $$("[data-icon]", root)) el.replaceWith(icon(el.dataset.icon, el.className));
  for (const k of $$("kbd.key", root)) if (k.textContent === "Ctrl") k.textContent = MOD;
}
function toolIcon(name) {
  const n = (name || "").toLowerCase();
  if (/bash|shell|command|exec/.test(n)) return "terminal";
  if (/write|edit|replace|patch|notebook|file_change/.test(n)) return "pen";
  if (/read|file|view/.test(n)) return "file";
  if (/grep|glob|search|find|ls|list/.test(n)) return "search";
  if (/web|fetch|url|http/.test(n)) return "globe";
  if (/todo|plan/.test(n)) return "list";
  if (/task|agent/.test(n)) return "bot";
  return "tool";
}

/* =====================================================================
   Toasts, tooltips, popovers, modals
   ===================================================================== */
function toast(msg, kind = "ok", action) {
  const t = h("div", { class: "toast " + (kind === true ? "err" : kind) },
    icon(kind === true || kind === "err" ? "alert" : kind === "info" ? "bell" : "circle-check"),
    h("span", {}, msg),
    action ? h("button", { class: "btn small", onclick: () => { action.run(); t.remove(); } }, action.label) : null);
  $("#toasts").append(t);
  setTimeout(() => { t.classList.add("out"); setTimeout(() => t.remove(), 220); }, kind === true || kind === "err" ? 6500 : action ? 6000 : 3200);
}

const keyLabel = (k) => (k === "Ctrl" ? MOD : k === "Shift" ? "⇧" : k === "Alt" ? (isMac ? "⌥" : "Alt") : k === "Enter" ? "↵" : k);
const Tip = { timer: null, warmUntil: 0, target: null };
function showTip(el) {
  const tip = $("#tooltip");
  const text = el.dataset.tip;
  if (!text) return;
  tip.textContent = "";
  tip.append(h("span", {}, text));
  const keys = (el.dataset.keys || "").split(" ").filter(Boolean);
  if (keys.length) tip.append(h("span", { class: "keys" }, keys.map((k) => h("kbd", { class: "key" }, keyLabel(k)))));
  tip.classList.toggle("no-keys", !keys.length);
  tip.hidden = false;
  const r = el.getBoundingClientRect();
  const tr = tip.getBoundingClientRect();
  let top = r.bottom + 8;
  if (top + tr.height > window.innerHeight - 8) top = r.top - tr.height - 8;
  let left = r.left + r.width / 2 - tr.width / 2;
  left = Math.max(8, Math.min(left, window.innerWidth - tr.width - 8));
  tip.style.top = top + "px";
  tip.style.left = left + "px";
}
function hideTip() {
  clearTimeout(Tip.timer);
  if (!$("#tooltip").hidden) Tip.warmUntil = Date.now() + 600;
  $("#tooltip").hidden = true;
  Tip.target = null;
}
document.addEventListener("mouseover", (e) => {
  const el = e.target.closest && e.target.closest("[data-tip]");
  if (el === Tip.target) return;
  hideTip();
  if (!el || el.getAttribute("aria-expanded") === "true") return;
  Tip.target = el;
  Tip.timer = setTimeout(() => showTip(el), Date.now() < Tip.warmUntil ? 40 : 480);
});
document.addEventListener("mousedown", hideTip, true);
document.addEventListener("scroll", hideTip, true);

/** A floating menu anchored to an element. Items: {label, sub, icon, iconEl, right, selected, disabled, danger, onSelect} | {group} | {sep:true} */
const Pop = { anchor: null, items: [], hl: -1, onClose: null };
function openMenu(anchor, opts) {
  if (Pop.anchor === anchor) return closeMenu();
  closeMenu();
  hideTip();
  const pop = $("#popover");
  pop.textContent = "";
  pop.className = "popover";
  Pop.anchor = anchor;
  Pop.opts = opts;
  anchor.setAttribute("aria-expanded", "true");
  if (opts.title) pop.append(h("div", { class: "pop-head" }, opts.title));
  let input = null;
  if (opts.search) {
    input = h("input", { type: "text", placeholder: opts.search, spellcheck: "false", autocomplete: "off" });
    pop.append(h("div", { class: "pop-search" }, icon("search"), input));
    input.addEventListener("input", () => drawMenu(input.value));
    input.addEventListener("keydown", menuKeys);
  }
  pop.append(h("div", { class: "pop-list" }));
  pop.hidden = false;
  drawMenu("");
  // position
  const r = anchor.getBoundingClientRect();
  const pr = pop.getBoundingClientRect();
  const width = Math.max(pr.width, opts.minWidth || 0);
  pop.style.minWidth = width + "px";
  let left = opts.align === "right" ? r.right - width : r.left;
  left = Math.max(8, Math.min(left, window.innerWidth - width - 8));
  const below = window.innerHeight - r.bottom - 12;
  if (below < Math.min(pr.height, 280) && r.top > below) {
    pop.classList.add("up");
    pop.style.top = "";
    pop.style.bottom = window.innerHeight - r.top + 6 + "px";
  } else {
    pop.style.bottom = "";
    pop.style.top = r.bottom + 6 + "px";
  }
  pop.style.left = left + "px";
  pop.tabIndex = -1;
  (input || pop).focus({ preventScroll: true });
  pop.onkeydown = input ? null : menuKeys;
}
function drawMenu(q) {
  const list = $("#popover .pop-list");
  list.textContent = "";
  const ql = q.trim().toLowerCase();
  let items = Pop.opts.items;
  if (ql) items = items.filter((it) => it.label && (it.label + " " + (it.sub || "")).toLowerCase().includes(ql));
  if (ql && Pop.opts.custom) items = [...items, ...Pop.opts.custom(q.trim(), items)];
  Pop.items = [];
  for (const it of items) {
    if (it.group) { if (!ql) list.append(h("div", { class: "pop-group" }, it.group, it.groupRight || null)); continue; }
    if (it.sep) { if (!ql) list.append(h("div", { class: "pop-sep" })); continue; }
    const i = Pop.items.length;
    const el = h("button", {
      class: "pop-item" + (it.disabled ? " disabled" : "") + (it.danger ? " danger" : ""),
      role: "menuitem",
      onmousemove: () => setHl(i),
      onclick: () => pick(i),
    },
    it.iconEl || (it.icon ? icon(it.icon) : h("span")),
    h("span", { class: "pl" }, h("span", {}, it.label), it.sub ? h("small", {}, it.sub) : null),
    it.selected ? icon("check", "check") : it.right ? h("span", { class: "right" }, it.right) : h("span"));
    Pop.items.push({ ...it, el });
    list.append(el);
  }
  if (!Pop.items.length) list.append(h("div", { class: "pop-empty" }, "Nothing matches."));
  const sel = Pop.items.findIndex((x) => x.selected);
  setHl(ql ? Pop.items.findIndex((x) => !x.disabled) : sel >= 0 ? sel : Pop.items.findIndex((x) => !x.disabled), true);
}
function setHl(i, scroll) {
  Pop.items.forEach((x, j) => x.el.classList.toggle("hl", j === i));
  Pop.hl = i;
  if (scroll && Pop.items[i]) Pop.items[i].el.scrollIntoView({ block: "nearest" });
}
function pick(i) {
  const it = Pop.items[i];
  if (!it || it.disabled) return;
  closeMenu();
  it.onSelect && it.onSelect();
}
function menuKeys(e) {
  const n = Pop.items.length;
  if (!n && e.key !== "Escape") return;
  const step = (d) => {
    let i = Pop.hl;
    for (let k = 0; k < n; k++) { i = (i + d + n) % n; if (!Pop.items[i].disabled) break; }
    setHl(i, true);
  };
  if (e.key === "ArrowDown") { e.preventDefault(); step(1); }
  else if (e.key === "ArrowUp") { e.preventDefault(); step(-1); }
  else if (e.key === "Enter") { e.preventDefault(); pick(Pop.hl); }
  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
  else if (e.key === "Tab") closeMenu();
}
function closeMenu(refocus) {
  if (!Pop.anchor) return;
  const a = Pop.anchor;
  a.setAttribute("aria-expanded", "false");
  Pop.anchor = null;
  $("#popover").hidden = true;
  if (refocus) a.focus();
}
document.addEventListener("mousedown", (e) => {
  if (Pop.anchor && !$("#popover").contains(e.target) && !Pop.anchor.contains(e.target)) closeMenu();
});
window.addEventListener("resize", () => closeMenu());

function openModal(title, build, opts = {}) {
  closeMenu();
  $("#modal-title").textContent = title;
  const card = $("#modal .modal-card");
  card.classList.toggle("narrow", !!opts.narrow);
  const body = $("#modal-body");
  body.textContent = "";
  build(body);
  hydrateIcons(body);
  $("#modal").hidden = false;
}
function closeModal() { $("#modal").hidden = true; }

function confirmModal({ title, text, confirm, danger }) {
  return new Promise((resolve) => {
    openModal(title, (body) => {
      const ok = h("button", { class: "btn " + (danger ? "danger" : "silver"), onclick: () => { closeModal(); resolve(true); } }, confirm);
      body.append(h("p", { class: "modal-lead" }, text),
        h("div", { class: "modal-actions" }, h("button", { class: "btn ghost", onclick: () => { closeModal(); resolve(false); } }, "Cancel"), ok));
      setTimeout(() => ok.focus(), 0);
    }, { narrow: true });
  });
}

/* =====================================================================
   State
   ===================================================================== */
const store = {
  get: (k, d) => { try { const v = localStorage.getItem("supergravity:" + k); return v == null ? d : JSON.parse(v); } catch (_) { return d; } },
  set: (k, v) => { try { localStorage.setItem("supergravity:" + k, JSON.stringify(v)); } catch (_) { /* private mode */ } },
};
const S = {
  convs: [],
  filter: "all",
  query: "",
  current: null,
  meta: null,
  events: [],
  lastSeq: 0,
  stopStream: null,
  detection: null,
  settings: null,
  workspaces: [],
  usage: {},
  home: { provider: store.get("provider", null), workspace: store.get("workspace", ""), mode: store.get("mode", "auto_edit"), model: {} },
  recent: "all",
  collapsed: new Set(store.get("collapsed", [])),
  panelTab: "task",
  filesPath: "",
  live: "",
  view: { kind: null, path: null },
  approval: {}, // request_id -> { opt, note }
  seenApprovals: new Set(),
};
const providers = () => (S.detection && S.detection.providers) || [];
const providerOf = (k) => providers().find((p) => p.kind === k);
const needsYou = (c) => !c.archived && (c.pending_approvals > 0 || c.status === "waiting" || c.status === "error" || c.unread);
const isBusy = (m) => m && (m.status === "running" || m.status === "waiting");

function convState(m) {
  if (m.status === "idle") return m.turns > 0 ? "done" : "idle";
  return m.status;
}
const STATE_TEXT = { running: "Working", waiting: "Needs approval", done: "Done", idle: "Idle", error: "Error" };
function statusPill(m) {
  const st = convState(m);
  return h("span", { class: "pill " + st }, STATE_TEXT[st] || st);
}

/* =====================================================================
   Sidebar
   ===================================================================== */
function renderList() {
  const list = $("#conv-list");
  list.textContent = "";
  const q = S.query.toLowerCase();
  const live = S.convs.filter((c) => !c.archived);
  let items = S.convs.filter((c) => (S.filter === "archived" ? c.archived : !c.archived));
  if (S.filter === "inbox") items = items.filter(needsYou);
  if (q) items = items.filter((c) => (c.title + " " + (c.preview || "") + " " + c.workspace + " " + providerLabel(c.provider)).toLowerCase().includes(q));

  const inboxN = live.filter(needsYou).length;
  const ic = $("#inbox-count");
  ic.hidden = inboxN === 0;
  ic.textContent = inboxN;
  $("#all-count").textContent = live.length || "";
  $("#archived-count").textContent = S.convs.length - live.length || "";
  const waiting = live.filter((c) => c.status === "waiting").length;
  document.title = waiting ? `(${waiting}) Supergravity` : inboxN ? `(${inboxN}) Supergravity` : "Supergravity";

  if (!items.length) {
    list.append(h("div", { class: "empty-list" },
      q ? "No agents match your search." : S.filter === "inbox" ? "You're all caught up. Agents that need you show up here." : S.filter === "archived" ? "Archived agents show up here." : "No agents yet.\nStart one with New agent."));
    return;
  }
  const groups = new Map();
  for (const c of items) {
    if (!groups.has(c.workspace)) groups.set(c.workspace, []);
    groups.get(c.workspace).push(c);
  }
  for (const [ws, cs] of groups) {
    const collapsed = S.collapsed.has(ws) && !q && S.filter === "all" && !cs.some((c) => c.id === S.current);
    const g = h("div", { class: "ws-group" + (collapsed ? " collapsed" : "") },
      h("button", {
        class: "ws-head",
        "data-tip": ws,
        onclick: () => {
          if (S.collapsed.has(ws)) S.collapsed.delete(ws); else S.collapsed.add(ws);
          store.set("collapsed", [...S.collapsed]);
          renderList();
        },
      }, folder(ws), h("span", { class: "name" }, base(ws)), h("span", { class: "n" }, cs.length), icon("chevron-down", "caret")));
    const box = h("div", { class: "ws-items" });
    for (const c of cs) box.append(convRow(c));
    g.append(box);
    list.append(g);
  }
}

function convRow(c) {
  const st = convState(c);
  let sub, subCls = "";
  if (c.status === "waiting") { sub = c.pending_approvals > 1 ? `${c.pending_approvals} approvals waiting` : "Needs your approval"; subCls = "amber"; }
  else if (c.status === "running") { sub = "Working…"; subCls = "blue"; }
  else if (c.status === "error") { sub = "Stopped with an error"; subCls = "red"; }
  else sub = c.preview || `${providerLabel(c.provider)} · ${modeLabel(c.mode)}`;
  const right = c.pending_approvals > 0
    ? h("span", { class: "need-badge" }, c.pending_approvals)
    : c.unread && c.id !== S.current ? h("span", { class: "unread-dot", "aria-label": "Unread" }) : h("span", { class: "time" }, ago(c.updated_at));
  return h("div", {
    class: "conv-item" + (c.id === S.current ? " active" : "") + (c.unread && c.id !== S.current ? " unread" : ""),
    role: "button", tabindex: "0",
    onclick: () => openConv(c.id),
    onkeydown: (e) => { if (e.key === "Enter") openConv(c.id); },
  }, h("span", { class: "ring " + st }), h("span", { class: "t" }, c.title), right, h("span", { class: "sub " + subCls }, sub));
}

function renderSideFoot() {
  // usage meters
  const card = $("#usage-card");
  card.textContent = "";
  const windows = Object.values(S.usage || {}).filter((w) => w.utilization != null);
  card.hidden = !windows.length;
  if (windows.length) {
    const prov = windows[0].provider;
    card.append(h("div", { class: "usage-head" }, icon("battery"), h("b", {}, providerLabel(prov)), "plan usage"));
    const order = { five_hour: 0, seven_day: 1, seven_day_opus: 2, seven_day_sonnet: 3 };
    windows.sort((a, b) => (order[a.window] ?? 9) - (order[b.window] ?? 9));
    const names = { five_hour: "5-hour window", seven_day: "Weekly", seven_day_opus: "Weekly · Opus", seven_day_sonnet: "Weekly · Sonnet" };
    for (const w of windows) {
      const pct = Math.max(0, Math.min(100, w.utilization * 100));
      const heat = pct >= 85 ? "hot" : pct >= 60 ? "warm" : "";
      const bar = w.window === "five_hour"
        ? h("div", { class: "segbar " + heat }, Array.from({ length: 20 }, (_, i) => h("i", { class: i < Math.round(pct / 5) || (i === 0 && pct > 0) ? "on" : "" })))
        : h("div", { class: "thinbar " + (heat === "hot" ? "hot" : "") }, h("i", { style: `width:${Math.max(pct, pct > 0 ? 2 : 0)}%` }));
      card.append(h("div", { class: "meter-row", "data-tip": w.resets_at ? "Resets " + new Date(w.resets_at * 1000).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }) : null },
        h("span", { class: "lbl" }, names[w.window] || w.window),
        h("span", { class: "val" }, (pct < 10 && pct > 0 ? pct.toFixed(1) : Math.round(pct)) + "%"),
        bar,
        w.resets_at ? h("span", { class: "foot" }, "Resets in ", h("b", {}, untilText(w.resets_at))) : null));
    }
  }
  // account row
  const ready = providers().filter((p) => p.ready);
  const withAccount = ready.find((p) => p.account) || ready[0];
  const av = $("#account-avatar");
  const name = $("#account-name");
  if (withAccount) {
    const label = withAccount.account || `${withAccount.label} · ${withAccount.source === "api_key" ? "API key" : "signed in"}`;
    av.textContent = (withAccount.account || withAccount.label).trim()[0].toUpperCase();
    av.classList.remove("off");
    name.textContent = label;
    name.title = label;
  } else {
    av.textContent = "·";
    av.classList.add("off");
    name.textContent = S.detection ? "No agent signed in" : "Checking…";
  }
  // brand subtitle
  const n = ready.length, total = providers().length;
  $("#brand-sub").textContent = !S.detection ? "Checking agents…" : n ? `${n} of ${total} agents ready` : "No agents ready yet";
}

/* =====================================================================
   Home
   ===================================================================== */
function showHome() {
  if (S.stopStream) S.stopStream();
  S.stopStream = null;
  S.current = null;
  S.meta = null;
  $("#app").classList.add("home");
  $("#app").classList.remove("side-open");
  $("#home").hidden = false;
  $("#conv").hidden = true;
  renderList();
  renderHome();
  setTimeout(() => $("#home-prompt").focus(), 0);
}

function homeProvider() {
  const ps = providers();
  let k = S.home.provider;
  if (!k || !ps.some((p) => p.kind === k)) {
    const def = S.settings && S.settings.default_provider;
    const pick = ps.find((p) => p.kind === def && p.ready) || ps.find((p) => p.ready) || ps[0];
    k = pick ? pick.kind : "claude";
  }
  return k;
}

function renderHome() {
  if (!S.current) $("#app").classList.add("home");
  const hr = new Date().getHours();
  $("#greeting-title").textContent = hr < 5 ? "Working late" : hr < 12 ? "Good morning" : hr < 18 ? "Good afternoon" : "Good evening";
  const live = S.convs.filter((c) => !c.archived);
  const waiting = live.filter((c) => c.status === "waiting").length;
  const running = live.filter((c) => c.status === "running").length;
  const sub = $("#greeting-sub");
  sub.textContent = "";
  if (waiting) sub.append(h("b", { class: "amber" }, plural(waiting, "agent")), ` ${waiting === 1 ? "needs" : "need"} your approval`, running ? `, and ${running} ${running === 1 ? "is" : "are"} working.` : ".");
  else if (running) sub.append(h("b", {}, plural(running, "agent")), ` ${running === 1 ? "is" : "are"} working. Start another, or check in on them below.`);
  else sub.append("What should an agent work on?");
  $("#home-updated").textContent = live.length ? `${plural(live.length, "agent")} · ${plural(S.workspaces.length, "workspace")}` : "";

  renderLauncher();
  renderStats();
  renderRecent();
  renderConnections();
}

function renderLauncher() {
  const kind = homeProvider();
  const p = providerOf(kind);
  // workspace chip
  const ws = S.workspaces.includes(S.home.workspace) ? S.home.workspace : S.workspaces[0] || "";
  S.home.workspace = ws;
  const wc = $("#chip-workspace");
  wc.querySelector(".chip-label").textContent = ws ? base(ws) : "Choose a workspace";
  wc.classList.toggle("warn", !ws);
  wc.dataset.tip = ws || "Pick the folder the agent works in";
  // provider chip
  const pc = $("#chip-provider");
  pc.querySelector(".chip-label").textContent = p ? p.label : providerLabel(kind);
  pc.querySelector(".prov-dot").classList.toggle("off", !(p && p.ready));
  pc.dataset.tip = p ? (p.ready ? `${p.source === "api_key" ? "Using an API key" : "Using your sign-in"}${p.account ? " · " + p.account : ""}` : p.hint || "Not ready") : "";
  // model chip
  const defModel = S.settings && S.settings.providers && S.settings.providers[kind] && S.settings.providers[kind].default_model;
  const model = S.home.model[kind] !== undefined ? S.home.model[kind] : defModel || "";
  $("#chip-model .chip-label").textContent = model || "Default model";
  // mode chip
  const mode = MODES[S.home.mode] ? S.home.mode : "auto_edit";
  const mc = $("#chip-mode");
  mc.querySelector(".chip-label").textContent = modeLabel(mode);
  mc.querySelector(".ic").replaceWith(icon(MODES[mode].icon));
  mc.classList.toggle("danger", mode === "autopilot");
  // note
  const note = $("#home-note");
  note.textContent = "";
  note.className = "launch-note";
  let ic = "shield", text;
  if (!p) text = "Checking which agents are installed…";
  else if (!p.installed) { note.classList.add("warn"); ic = "alert"; text = `${p.label} isn't installed. Install it with: ${p.install_command}`; }
  else if (!p.ready) { note.classList.add("warn"); ic = "alert"; text = p.hint || `${p.label} isn't signed in. Run ${p.login_command} once.`; }
  else if (mode === "autopilot") { note.classList.add("warn"); ic = "zap"; text = "Autopilot runs every edit and command without asking. Use it in a folder you can throw away."; }
  else if (mode === "plan") { ic = "eye"; text = `Read-only: ${p.label} can look around and propose a plan, but can't change anything.`; }
  else if (p.supports_approvals) text = mode === "ask" ? `${p.label} asks here before every edit and command.` : `Edits go through. ${p.label} asks here before running commands.`;
  else { ic = "info"; text = `${p.label} can't ask for approval while it runs, so the mode sets its sandbox: ${(kind === "codex" ? CODEX_MODE : GEMINI_MODE)[mode].toLowerCase()}.`; }
  note.append(icon(ic), h("span", {}, text));
  $("#home-start").disabled = !(p && p.ready);
}

function workspaceMenu(anchor, current, onPick) {
  openMenu(anchor, {
    search: "Search workspaces",
    minWidth: 300,
    items: [
      { group: "Workspaces" },
      ...S.workspaces.map((w) => ({ iconEl: folder(w), label: base(w), sub: w, selected: w === current, onSelect: () => onPick(w) })),
      ...(S.workspaces.length ? [{ sep: true }] : []),
      { icon: "plus", label: "Add a folder…", sub: "Any project folder on this computer", onSelect: () => addWorkspaceFlow(onPick) },
    ],
  });
}

function providerMenu(anchor) {
  const cur = homeProvider();
  openMenu(anchor, {
    minWidth: 300,
    items: [
      { group: "Agent" },
      ...providers().map((p) => ({
        iconEl: h("span", { class: "ring " + (p.ready ? "done" : p.installed ? "waiting" : "idle"), style: "width:12px;height:12px;margin:0 3px;box-shadow:none;animation:none" }),
        label: p.label,
        sub: p.ready ? `${p.source === "api_key" ? "API key" : p.auth_method || "Signed in"}${p.account ? " · " + p.account : ""}` : p.installed ? "Not signed in" : "Not installed",
        selected: p.kind === cur,
        onSelect: () => { S.home.provider = p.kind; store.set("provider", p.kind); renderLauncher(); },
      })),
      { sep: true },
      { icon: "settings", label: "Sign-in & API keys…", onSelect: openSettings },
    ],
  });
}

function modelMenu(anchor, kind, current, onPick) {
  const p = providerOf(kind);
  const models = (p && p.models) || ["default"];
  openMenu(anchor, {
    search: "Search or type a model name",
    minWidth: 260,
    items: [
      { group: `${providerLabel(kind)} models` },
      ...models.map((m) => ({ icon: "cpu", label: m === "default" ? "Default" : m, sub: m === "default" ? "Whatever the CLI picks" : null, selected: (m === "default" ? "" : m) === (current || ""), onSelect: () => onPick(m === "default" ? "" : m) })),
      ...(current && !models.includes(current) ? [{ icon: "cpu", label: current, sub: "Custom", selected: true, onSelect: () => onPick(current) }] : []),
    ],
    custom: (q, shown) => (shown.some((x) => x.label === q) || !/^[\w.:@/-]+$/.test(q) ? [] : [{ icon: "plus", label: `Use “${q}”`, sub: "A model name the CLI accepts", onSelect: () => onPick(q) }]),
  });
}

function modeMenu(anchor, kind, current, onPick) {
  const p = providerOf(kind);
  const note = (m) => (kind === "codex" ? CODEX_MODE[m] : kind === "gemini" ? GEMINI_MODE[m] : MODES[m].desc);
  openMenu(anchor, {
    minWidth: 320,
    items: [
      { group: "What may the agent do without asking?" },
      ...Object.entries(MODES).map(([k, m]) => ({ icon: m.icon, label: m.label, sub: note(k), selected: k === current, danger: k === "autopilot", onSelect: () => onPick(k) })),
      ...(p && !p.supports_approvals ? [{ sep: true }, { icon: "info", label: "No approval prompts", sub: `${p.label} can't pause to ask, so modes map to sandboxes.`, disabled: true }] : []),
    ],
  });
}

function renderStats() {
  const live = S.convs.filter((c) => !c.archived);
  const running = live.filter((c) => c.status === "running").length;
  const waiting = live.filter((c) => c.status === "waiting" || c.pending_approvals > 0).length;
  const needs = live.filter(needsYou).length;
  const unread = live.filter((c) => c.unread && c.status !== "waiting").length;
  const done = live.filter((c) => c.status === "idle" && c.turns > 0).length;
  const turns = live.reduce((a, c) => a + (c.turns || 0), 0);
  const wss = new Set(live.map((c) => c.workspace)).size;
  const card = (cls, label, num, foot, glyph, onclick) =>
    h(onclick ? "button" : "div", { class: "stat " + cls, onclick }, h("div", { class: "lbl" }, label), h("div", { class: "num" }, num), h("div", { class: "foot" }, foot), h("div", { class: "glyph" }, icon(glyph)));
  const box = $("#stats");
  box.textContent = "";
  box.append(
    card("blue", "Working now", running, running ? "agents running in the background" : "no agents running", "activity", running ? () => setRecent("active") : null),
    card("amber", "Needs you", needs, waiting ? `${waiting} waiting for approval` : unread ? `${unread} with news you haven't read` : "nothing waiting on you", "bell", needs ? () => setRecent("needs") : null),
    card("green", "Finished", done, h("span", {}, h("b", {}, fmtN(turns)), ` ${turns === 1 ? "turn" : "turns"} in total`), "circle-check"),
    card("", "Workspaces", wss || S.workspaces.length, `${plural(S.workspaces.length, "folder")} saved`, "folder"));
}

function setRecent(f) {
  S.recent = f;
  for (const b of $$("#recent-seg .seg")) b.classList.toggle("active", b.dataset.recent === f);
  renderRecent();
  $("#recent").scrollIntoView({ behavior: "smooth", block: "center" });
}

function renderRecent() {
  const wrap = $("#recent");
  wrap.textContent = "";
  let rows = S.convs.filter((c) => !c.archived);
  if (S.recent === "active") rows = rows.filter(isBusy);
  if (S.recent === "needs") rows = rows.filter(needsYou);
  rows = rows.slice(0, 8);
  if (!rows.length) {
    wrap.append(h("div", { class: "table-empty" }, S.recent === "all" ? "No agents yet. Describe a task above to start one." : S.recent === "active" ? "No agents are running right now." : "Nothing needs you right now."));
    return;
  }
  const tbody = h("tbody");
  for (const c of rows) {
    tbody.append(h("tr", { tabindex: "0", onclick: () => openConv(c.id), onkeydown: (e) => { if (e.key === "Enter") openConv(c.id); } },
      h("td", {}, h("div", { class: "cell-agent" }, h("span", { class: "ring " + convState(c) }), h("span", { class: "t" }, c.title))),
      h("td", { class: "hide-sm" }, h("span", { class: "cell-ws", "data-tip": c.workspace }, folder(c.workspace), base(c.workspace))),
      h("td", {}, statusPill(c)),
      h("td", { class: "hide-sm" }, providerLabel(c.provider)),
      h("td", { class: "hide-sm" }, h("span", { class: "cell-ws" }, icon(MODES[c.mode] ? MODES[c.mode].icon : "shield"), modeLabel(c.mode))),
      h("td", { class: "cell-num" }, agoLong(c.updated_at))));
  }
  wrap.append(h("table", { class: "grid" },
    h("thead", {}, h("tr", {}, h("th", {}, "Agent"), h("th", { class: "hide-sm" }, "Workspace"), h("th", {}, "Status"), h("th", { class: "hide-sm" }, "Runs on"), h("th", { class: "hide-sm" }, "Mode"), h("th", {}, "Updated"))),
    tbody));
}

function cmdBox(text) {
  return h("div", { class: "cmd" }, h("span", {}, text),
    h("button", { "data-tip": "Copy", onclick: async (e) => {
      try { await navigator.clipboard.writeText(text); toast("Copied to the clipboard."); } catch (_) { toast("Couldn't copy. Select the text instead.", true); }
      e.currentTarget.blur();
    } }, icon("copy")));
}

function renderConnections() {
  const grid = $("#home-status");
  grid.textContent = "";
  if (!S.detection) { grid.append(h("div", { class: "table-empty" }, "Checking which agents are installed…")); return; }
  for (const p of providers()) {
    const state = p.ready ? "ready" : p.installed ? "half" : "none";
    const pill = p.ready ? h("span", { class: "pill done" }, p.source === "api_key" ? "API key" : "Signed in")
      : p.installed ? h("span", { class: "pill waiting" }, "Not signed in") : h("span", { class: "pill idle" }, "Not installed");
    grid.append(h("div", { class: "conn" },
      h("div", { class: "conn-head" }, h("span", { class: "conn-logo" }, icon(p.kind === "claude" ? "bot" : "terminal")), h("span", { class: "name" }, p.label), pill),
      h("div", { class: "conn-bar" }, h("i", { class: state })),
      p.ready ? h("div", { class: "conn-line" }, icon(p.source === "api_key" ? "key" : "user"), h("span", { class: "v" }, p.account || (p.source === "api_key" ? "Your API key" : p.auth_method || "Signed in"))) : null,
      h("div", { class: "conn-line split" }, h("span", {}, p.supports_approvals ? "Approvals in Supergravity" : "Sandbox by mode"), p.version ? h("b", { class: "mono" }, p.version.replace(/\s*\(.*\)$/, "")) : h("span", { class: "faint" }, "—")),
      !p.installed ? cmdBox(p.install_command) : !p.ready && p.source !== "api_key" ? cmdBox(p.login_command) : null));
  }
  for (const a of (S.detection && S.detection.desktop_apps) || []) {
    if (!a.installed) continue;
    grid.append(h("div", { class: "conn" },
      h("div", { class: "conn-head" }, h("span", { class: "conn-logo" }, icon("laptop")), h("span", { class: "name" }, a.name), h("span", { class: "pill plain" }, "Detected")),
      h("div", { class: "conn-line", style: "align-items:flex-start;line-height:1.55" }, icon("info"), h("span", {}, a.note))));
  }
}

async function addWorkspaceFlow(after) {
  const home = (await api("/api/workspaces").catch(() => ({}))).home || "";
  openModal("Add a workspace", (body) => {
    const input = h("input", { type: "text", class: "input mono", value: home ? home + "/" : "", placeholder: "/path/to/project", spellcheck: "false", autocomplete: "off" });
    const go = async () => {
      try {
        const r = await api("/api/workspaces", { method: "POST", body: { path: input.value.trim() } });
        await loadWorkspaces();
        closeModal();
        toast(`Added ${base(r.path)}.`);
        if (after) after(r.path);
      } catch (e) { toast(e.message, true); input.focus(); }
    };
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
    body.append(
      h("p", { class: "modal-lead" }, "Type the full path of a project folder on this computer. Agents you start there can read and change files inside it."),
      input,
      h("div", { class: "modal-actions" }, h("button", { class: "btn ghost", onclick: closeModal }, "Cancel"), h("button", { class: "btn silver", onclick: go }, "Add folder")));
    setTimeout(() => { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }, 0);
  }, { narrow: true });
}

async function startAgent() {
  const promptEl = $("#home-prompt");
  const prompt = promptEl.value.trim();
  const kind = homeProvider();
  const p = providerOf(kind);
  if (!S.home.workspace) return addWorkspaceFlow((w) => { S.home.workspace = w; store.set("workspace", w); renderLauncher(); });
  if (!p || !p.ready) return toast(p ? p.hint || `${p.label} isn't ready.` : "Still checking agents…", true);
  if (!prompt) { promptEl.focus(); return toast("Describe the task first.", "info"); }
  const btn = $("#home-start");
  btn.disabled = true;
  const defModel = S.settings && S.settings.providers && S.settings.providers[kind] && S.settings.providers[kind].default_model;
  const model = S.home.model[kind] !== undefined ? S.home.model[kind] : defModel || "";
  try {
    const meta = await api("/api/conversations", {
      method: "POST",
      body: { workspace: S.home.workspace, provider: kind, model: model || null, mode: S.home.mode, prompt },
    });
    promptEl.value = "";
    upsertConv(meta);
    openConv(meta.id);
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
  }
}

/* =====================================================================
   Conversation
   ===================================================================== */
async function openConv(id) {
  if (S.stopStream) S.stopStream();
  closeMenu();
  S.current = id;
  S.events = [];
  S.lastSeq = 0;
  S.live = "";
  S.view = { kind: null, path: null };
  S.filesPath = "";
  $("#app").classList.remove("home", "side-open");
  $("#home").hidden = true;
  $("#conv").hidden = false;
  $("#timeline").textContent = "";
  try {
    const data = await api(`/api/conversations/${id}`);
    if (S.current !== id) return;
    S.meta = data.meta;
    S.events = data.events;
    S.lastSeq = data.events.length ? data.events[data.events.length - 1].seq : 0;
    for (const e of S.events) if (e.kind === "permission_request") S.seenApprovals.add(e.request_id);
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
  setTimeout(() => { if (!pendingApproval()) $("#composer-input").focus(); else focusApproval(); }, 0);
}

function connectStream(id) {
  S.stopStream = streamSSE(`/api/conversations/${id}/stream?after=${S.lastSeq}`, (ev, data) => {
    if (S.current !== id) return;
    if (ev === "resync") return openConv(id);
    onEvent(JSON.parse(data));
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
  if (env.kind === "permission_request" && !S.seenApprovals.has(env.request_id)) {
    S.seenApprovals.add(env.request_id);
    // Take focus for the approval unless the person is in the middle of typing something.
    const a = document.activeElement;
    if (!(a && typing(a) && (a.value || a.textContent || "").trim())) setTimeout(focusApproval, 50);
  }
  if (["plan", "file_changed", "turn_complete", "tool_result"].includes(env.kind)) renderPanelSoon();
}

function renderConvHead() {
  const m = S.meta;
  if (!m) return;
  const title = $("#conv-title");
  if (title.contentEditable !== "true") title.textContent = m.title;
  const pill = $("#conv-pill");
  const st = convState(m);
  pill.className = "pill " + st;
  pill.textContent = m.archived ? "Archived" : STATE_TEXT[st];
  const crumb = $("#crumb-ws");
  crumb.textContent = "";
  crumb.append(folder(m.workspace), base(m.workspace));
  crumb.dataset.tip = m.workspace;
  const arch = $("#conv-archive");
  arch.dataset.tip = m.archived ? "Move back to agents" : "Archive";
  arch.classList.toggle("on", m.archived);

  const pc = $("#conv-provider");
  pc.querySelector(".chip-label").textContent = providerLabel(m.provider);
  const prov = providerOf(m.provider);
  pc.querySelector(".prov-dot").classList.toggle("off", !(prov && prov.ready));
  pc.dataset.tip = prov && prov.ready ? `${prov.source === "api_key" ? "API key" : "Your sign-in"}${prov.account ? " · " + prov.account : ""}` : "Not ready";
  $("#conv-model .chip-label").textContent = m.model || "Default model";
  const mc = $("#conv-mode");
  mc.querySelector(".chip-label").textContent = modeLabel(m.mode);
  mc.querySelector(".ic").replaceWith(icon((MODES[m.mode] || MODES.auto_edit).icon));
  mc.classList.toggle("danger", m.mode === "autopilot");

  const busy = isBusy(m);
  $("#stop").hidden = !busy;
  const banner = $("#composer-banner");
  banner.textContent = "";
  banner.className = "banner";
  if (m.status === "waiting") {
    banner.hidden = false;
    banner.classList.add("amber");
    banner.append(icon("bell"), h("span", {}, `${providerLabel(m.provider)} is waiting for your approval.`), h("button", { class: "btn small", onclick: focusApproval }, "Review"));
  } else if (busy && m.provider !== "claude") {
    banner.hidden = false;
    banner.append(icon("clock"), h("span", {}, `${providerLabel(m.provider)} is working. You can reply when this turn finishes.`));
  } else banner.hidden = true;
  const input = $("#composer-input");
  input.placeholder = busy && m.provider === "claude" ? "Queue a message for when the agent is ready" : busy ? "Wait for this turn to finish…" : "Reply, or give the agent a follow-up task";
  updateSend();
}
function updateSend() {
  const m = S.meta;
  const blocked = m && isBusy(m) && m.provider !== "claude";
  $("#send").disabled = blocked || !$("#composer-input").value.trim();
}

function renderLive() {
  let el = $("#live-text");
  const tl = $("#timeline .tl");
  if (!tl) return;
  if (!S.live) { if (el) el.remove(); return; }
  if (!el) {
    el = h("div", { id: "live-text", class: "msg-assistant md streaming" });
    tl.insertBefore(el, $("#working") || null);
    const w = $("#working");
    if (w) w.hidden = true;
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

function approvalTitle(tool, input) {
  const t = (tool || "").toLowerCase();
  if (/bash|shell|command|exec/.test(t)) return "Run this command?";
  if (/^write$|write_file|create/.test(t)) return `Write ${input && input.file_path ? base(input.file_path) : "a file"}?`;
  if (/edit|replace|patch/.test(t)) return `Edit ${input && input.file_path ? base(input.file_path) : "a file"}?`;
  if (/web|fetch/.test(t)) return "Fetch this page?";
  if (/read/.test(t)) return `Read ${input && input.file_path ? base(input.file_path) : "a file"}?`;
  return `Use ${tool}?`;
}
function approvalPreview(input) {
  if (!input || typeof input !== "object") return String(input ?? "");
  if (input.command) return input.command;
  if (input.url) return input.url + (input.prompt ? "\n\n" + input.prompt : "");
  if (input.file_path) {
    const extra = input.content != null ? String(input.content) : input.new_string != null ? String(input.new_string) : "";
    return input.file_path + (extra ? "\n\n" + extra.slice(0, 4000) + (extra.length > 4000 ? "\n…" : "") : "");
  }
  return JSON.stringify(input, null, 2);
}
const pendingApproval = () => {
  if (!S.meta || !isBusy(S.meta)) return null;
  const resolved = new Set(S.events.filter((e) => e.kind === "permission_resolved").map((e) => e.request_id));
  return S.events.find((e) => e.kind === "permission_request" && !resolved.has(e.request_id)) || null;
};
function focusApproval() {
  const card = $("#timeline .approval.live");
  if (!card) return;
  card.scrollIntoView({ behavior: "smooth", block: "center" });
  card.focus({ preventScroll: true });
}

function approvalCard(e) {
  const prov = providerLabel(S.meta && S.meta.provider);
  const sel = S.approval[e.request_id] || (S.approval[e.request_id] = { opt: 0, note: "" });
  const tool = e.tool_name;
  const opts = [
    { label: "Allow once" },
    { label: h("span", {}, "Always allow ", h("span", { class: "m" }, tool)), small: "For the rest of this agent's conversation" },
    { label: "Deny", deny: true },
    { label: `Deny and tell ${prov} what to do instead…`, deny: true, other: true },
  ];
  const confirmLabels = ["Allow", `Always allow`, "Deny", "Deny and send"];
  const card = h("div", { class: "approval live", tabindex: "-1", "data-rid": e.request_id });
  const draw = () => {
    card.textContent = "";
    const list = h("div", { class: "options", role: "radiogroup", "aria-label": "Your answer" });
    opts.forEach((o, i) => {
      list.append(h("button", {
        class: "option" + (sel.opt === i ? " sel" : "") + (o.deny ? " deny" : "") + (o.other ? " other" : ""),
        role: "radio", "aria-checked": sel.opt === i ? "true" : "false",
        onclick: () => choose(i),
        ondblclick: () => { choose(i); if (i !== 3) submit(); },
      }, h("span", { class: "radio" }), h("span", { class: "olabel" }, o.label, o.small ? h("small", {}, o.small) : null), h("kbd", { class: "key num" }, String(i + 1))));
      if (o.other && sel.opt === 3) {
        const ta = h("textarea", { "data-fk": "note-" + e.request_id, placeholder: `e.g. "Don't touch the lockfile, run the tests with npm test instead"`, rows: "2" });
        ta.value = sel.note;
        ta.addEventListener("input", () => { sel.note = ta.value; });
        ta.addEventListener("keydown", (ev) => { if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); submit(); } ev.stopPropagation(); });
        list.append(h("div", { class: "deny-note" }, ta));
      }
    });
    const btn = h("button", { class: "btn " + (sel.opt >= 2 ? "danger" : "silver"), onclick: submit }, confirmLabels[sel.opt], h("kbd", { class: "key" }, "↵"));
    card.append(
      h("div", { class: "approval-top" },
        h("div", { class: "approval-kicker" }, h("span", { class: "ring waiting" }), `${prov} is waiting for you`),
        h("h4", {}, approvalTitle(tool, e.input), h("span", { class: "tool" }, tool)),
        e.description ? h("div", { class: "desc" }, e.description) : h("div", { style: "height:8px" }),
        h("pre", {}, approvalPreview(e.input))),
      list,
      h("div", { class: "approval-foot" },
        h("span", { class: "keys" }, h("kbd", { class: "key" }, "1"), "–", h("kbd", { class: "key" }, "4"), " to choose"),
        btn));
  };
  const choose = (i) => {
    sel.opt = i;
    draw();
    if (i === 3) setTimeout(() => { const ta = card.querySelector("textarea"); if (ta) ta.focus(); }, 0);
    else card.focus({ preventScroll: true });
  };
  const submit = () => {
    card.querySelectorAll("button").forEach((b) => (b.disabled = true));
    decide(e.request_id, sel.opt <= 1, sel.opt === 1, sel.opt === 3 ? sel.note : null);
  };
  card._choose = choose;
  card._submit = submit;
  draw();
  return card;
}

/** Build the timeline from all events. Cheap enough to redo per event. */
function renderTimeline(force) {
  const t = $("#timeline");
  const openSteps = new Set($$(".step.open[data-key]", t).map((c) => c.dataset.key));
  const ae = document.activeElement;
  const focusKey = ae && t.contains(ae) && ae.dataset && ae.dataset.fk ? { k: ae.dataset.fk, s: ae.selectionStart, e: ae.selectionEnd } : null;
  const focusRid = ae && t.contains(ae) && ae.classList && ae.classList.contains("approval") ? ae.dataset.rid : null;

  const tl = h("div", { class: "tl" });
  const results = new Map();
  const resolved = new Map();
  for (const e of S.events) {
    if (e.kind === "tool_result") results.set(e.id, e);
    if (e.kind === "permission_resolved") resolved.set(e.request_id, e);
  }
  const live = isBusy(S.meta);
  let steps = null;
  const stepBox = () => { if (!steps) { steps = h("div", { class: "steps" }); tl.append(steps); } return steps; };
  const endSteps = () => { steps = null; };
  let files = [];
  const flushFiles = () => {
    if (!files.length) return;
    endSteps();
    const uniq = [...new Map(files.map((f) => [f.path, f])).values()];
    tl.append(h("div", { class: "chip-row" }, uniq.map((f) => h("button", { class: "file-chip", "data-tip": "Show the diff", onclick: () => showDiff(f.path) }, icon("pen"), h("span", {}, "Edited"), h("span", { class: "m" }, base(f.path))))));
    files = [];
  };
  const step = (key, cls, iconName, name, title, state, body) => {
    const el = h("div", { class: "step " + cls + (openSteps.has(key) ? " open" : ""), "data-key": key },
      h("div", { class: "step-head", onclick: (ev) => ev.currentTarget.parentElement.classList.toggle("open") },
        icon(iconName), h("span", { class: "name" }, name), h("span", { class: "title" }, title || ""), h("span", { class: "state" }, state, icon("chevron-right", "caret"))),
      h("div", { class: "step-body" }, body));
    stepBox().append(el);
  };

  for (const e of S.events) {
    switch (e.kind) {
      case "user_message":
        flushFiles(); endSteps();
        tl.append(h("div", { class: "msg-user" }, e.text));
        break;
      case "assistant_text":
        endSteps();
        tl.append(h("div", { class: "msg-assistant md", html: md(e.text) }));
        break;
      case "thinking":
        step("think-" + e.seq, "thinking", "bulb", "Thought", (e.text || "").split("\n")[0], null, e.text);
        break;
      case "tool_call": {
        if (e.name === "TodoWrite") {
          endSteps();
          tl.append(h("div", { class: "plan-inline" }, icon("list"), "Updated the task list ·", h("button", { onclick: () => { S.panelTab = "task"; ensurePanel(); renderPanel(); } }, "View")));
          break;
        }
        const r = results.get(e.id);
        const state = !r ? (live ? h("span", { class: "mini-spin", "aria-label": "Running" }) : h("span", {}, "No result"))
          : r.is_error ? h("span", { class: "bad" }, "Failed") : h("span", { class: "ok" }, icon("check"));
        const inputText = e.input && typeof e.input === "object" && e.input.command ? e.input.command : JSON.stringify(e.input, null, 2);
        step("tool-" + e.id, "", toolIcon(e.name), e.name, e.title || "", state, [
          h("div", { class: "label" }, "Input"), h("pre", {}, inputText),
          r ? [h("div", { class: "label" }, r.is_error ? "Error" : "Output"), h("pre", {}, (r.output || "(no output)").slice(0, 30000))] : null]);
        break;
      }
      case "permission_request": {
        endSteps();
        const res = resolved.get(e.request_id);
        if (res) {
          if (res.auto) break; // auto-approvals stay quiet
          tl.append(h("div", { class: "approval resolved" }, h("div", { class: "resolved-line" },
            res.allow ? h("span", { class: "ok" }, icon("circle-check")) : h("span", { class: "no" }, icon("ban")),
            h("span", {}, res.allow ? "Allowed" : "Denied"), h("span", { class: "m" }, e.tool_name + (e.input && e.input.command ? " · " + e.input.command.split("\n")[0] : e.input && e.input.file_path ? " · " + base(e.input.file_path) : "")))));
        } else if (live) {
          tl.append(approvalCard(e));
        } else {
          tl.append(h("div", { class: "approval resolved expired" }, h("div", { class: "resolved-line" }, icon("clock"), h("span", {}, "Expired"), h("span", { class: "m" }, e.tool_name), h("span", { class: "faint" }, "· the agent stopped before you answered"))));
        }
        break;
      }
      case "file_changed":
        files.push(e);
        break;
      case "turn_complete": {
        flushFiles(); endSteps();
        const bits = [];
        if (e.duration_ms) bits.push(e.duration_ms >= 60000 ? `${Math.floor(e.duration_ms / 60000)}m ${Math.round((e.duration_ms % 60000) / 1000)}s` : (e.duration_ms / 1000).toFixed(1) + "s");
        if (e.input_tokens || e.output_tokens) bits.push(`${fmtN(e.input_tokens)} in · ${fmtN(e.output_tokens)} out`);
        if (e.cost_usd != null && S.meta && providerUsesKey(S.meta.provider)) bits.push("$" + e.cost_usd.toFixed(4));
        tl.append(h("div", { class: "turn-foot" },
          e.is_error ? h("span", { class: "tf-st bad" }, icon("alert"), "Ended with an error") : h("span", { class: "tf-st ok" }, icon("circle-check"), "Done"),
          bits.map((b) => [h("span", { class: "dot-sep" }), h("span", {}, b)])));
        break;
      }
      case "error":
        endSteps();
        tl.append(h("div", { class: "callout error" }, icon("alert"), h("span", {}, e.message)));
        break;
      case "notice":
        endSteps();
        tl.append(h("div", { class: "callout" }, icon("info"), h("span", {}, e.text)));
        break;
    }
  }
  flushFiles();
  if (S.meta && S.meta.status === "running") {
    tl.append(h("div", { id: "working", class: "working", hidden: !!S.live }, h("span", { class: "ring running" }), h("span", { class: "shimmer" }, "Working…")));
  }
  if (!S.events.length) tl.append(h("div", { class: "working" }, h("span", { class: "ring running" }), h("span", { class: "shimmer" }, "Starting the agent…")));
  t.textContent = "";
  t.append(tl);
  hydrateIcons(tl);
  if (S.live) renderLive();
  if (focusKey) {
    const el = t.querySelector(`[data-fk="${CSS.escape(focusKey.k)}"]`);
    if (el) { el.focus({ preventScroll: true }); try { el.setSelectionRange(focusKey.s, focusKey.e); } catch (_) { /* not a text field */ } }
  } else if (focusRid) {
    const el = t.querySelector(`.approval[data-rid="${CSS.escape(focusRid)}"]`);
    if (el) el.focus({ preventScroll: true });
  }
  stickToBottom(force);
}
function providerUsesKey(kind) {
  const p = S.settings && S.settings.providers && S.settings.providers[kind];
  return p && p.source === "api_key";
}

async function decide(requestId, allow, always, message) {
  try {
    await api(`/api/conversations/${S.current}/permissions/${encodeURIComponent(requestId)}`, { method: "POST", body: { allow, always, message: message || null } });
    delete S.approval[requestId];
    setTimeout(() => { if (!pendingApproval()) $("#composer-input").focus({ preventScroll: true }); else focusApproval(); }, 60);
  } catch (e) {
    toast(e.message, true);
    renderTimeline(false);
  }
}

async function sendMessage() {
  const input = $("#composer-input");
  const text = input.value.trim();
  if (!text || !S.current || $("#send").disabled) return;
  input.value = "";
  autosize(input);
  updateSend();
  atBottom = true;
  try {
    await api(`/api/conversations/${S.current}/messages`, { method: "POST", body: { text } });
  } catch (e) {
    input.value = text;
    autosize(input);
    updateSend();
    toast(e.message, true);
  }
}

function stopAgent() {
  if (!S.current) return;
  api(`/api/conversations/${S.current}/interrupt`, { method: "POST" }).then(() => toast("Stopping the agent…", "info")).catch((e) => toast(e.message, true));
}

function startRename() {
  const t = $("#conv-title");
  if (!S.meta || t.contentEditable === "true") return;
  hideTip();
  t.contentEditable = "true";
  t.focus();
  document.getSelection().selectAllChildren(t);
  const finish = (save) => {
    t.contentEditable = "false";
    t.onkeydown = t.onblur = null;
    const v = t.textContent.trim();
    if (save && v && v !== S.meta.title) patchConv({ title: v });
    else t.textContent = S.meta.title;
  };
  t.onkeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); finish(true); }
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(false); }
  };
  t.onblur = () => finish(true);
}

/* =====================================================================
   Side panel
   ===================================================================== */
let panelTimer = null;
function renderPanelSoon() {
  clearTimeout(panelTimer);
  panelTimer = setTimeout(renderPanel, 250);
}

async function renderPanel() {
  const body = $("#panel-body");
  for (const t of $$(".tab")) t.classList.toggle("active", t.dataset.tab === S.panelTab);
  const changed = new Set(S.events.filter((e) => e.kind === "file_changed").map((e) => e.path)).size;
  const ct = $('.tab[data-tab="changes"]');
  ct.textContent = "Changes";
  if (changed) ct.append(h("span", { class: "badge" }, changed));
  if (!S.meta) { body.textContent = ""; return; }
  if (S.panelTab === "task") renderTaskTab(body);
  else if (S.panelTab === "changes") await renderChangesTab(body);
  else await renderFilesTab(body);
  hydrateIcons(body);
}

function pcard(title, iconName, side, ...content) {
  return h("div", { class: "pcard" }, h("div", { class: "pcard-head" }, h("h3", {}, icon(iconName), title), side ? h("span", { class: "side" }, side) : null), ...content);
}

function renderTaskTab(body) {
  body.textContent = "";
  const plan = [...S.events].reverse().find((e) => e.kind === "plan");
  if (plan && plan.items.length) {
    const n = plan.items.length;
    const done = plan.items.filter((i) => i.status === "completed").length;
    const pct = Math.round((done / n) * 100);
    const cols = Math.min(n, 24);
    body.append(pcard("Task list", "list", null, h("div", { class: "pcard-body" },
      h("div", { class: "progress-num" }, h("b", {}, `${done}/${n}`), h("span", {}, "done"), h("span", { class: "pct" }, pct + "%")),
      h("div", { class: "segbar", style: `grid-template-columns:repeat(${cols},1fr)` }, Array.from({ length: cols }, (_, i) => h("i", { class: i < Math.round((done / n) * cols) ? "on" : "" }))),
      h("ul", { class: "todo" }, plan.items.map((i) => h("li", { class: i.status }, h("span", { class: "box" }), h("span", {}, i.text)))))));
  } else {
    body.append(pcard("Task list", "list", null, h("div", { class: "pcard-empty" }, "No task list yet. Agents usually make one when the work has several steps.")));
  }

  const files = new Map();
  for (const e of S.events) if (e.kind === "file_changed") files.set(e.path, e);
  body.append(pcard("Files changed", "pen", files.size ? String(files.size) : null,
    files.size ? h("div", { class: "pcard-body" }, [...files.values()].map((f) => fileRow(f.path, f.change, () => showDiff(f.path))))
      : h("div", { class: "pcard-empty" }, "Nothing changed yet.")));

  const m = S.meta;
  const prov = providerOf(m.provider);
  const spend = providerUsesKey(m.provider) && m.cost_usd ? "$" + m.cost_usd.toFixed(4) : null;
  body.append(pcard("Details", "info", null, h("div", { class: "pcard-body" }, h("dl", { class: "form" },
    h("dt", {}, "Agent"), h("dd", {}, providerLabel(m.provider), prov && prov.source === "api_key" ? " · API key" : prov && prov.ready ? " · your sign-in" : ""),
    h("dt", {}, "Model"), h("dd", {}, m.model || "Default"),
    h("dt", {}, "Mode"), h("dd", {}, modeLabel(m.mode)),
    h("dt", {}, "Workspace"), h("dd", { class: "mono", "data-tip": m.workspace }, m.workspace),
    h("dt", {}, "Turns"), h("dd", {}, m.turns),
    spend ? [h("dt", {}, "Spend"), h("dd", {}, spend)] : null,
    h("dt", {}, "Session"), h("dd", { class: "mono", "data-tip": m.session_id || null }, m.session_id ? m.session_id.slice(0, 8) + "…" : "Not started"),
    h("dt", {}, "Started"), h("dd", {}, new Date(m.created_at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })),
    m.always_allow.length ? [h("dt", {}, "Always allowed"), h("dd", { class: "tag-list" }, m.always_allow.map((t) => h("span", { class: "tag", style: "padding-right:8px" }, t)))] : null))));
  if (S.view.kind) body.append(viewerBox());
}

const STATUS_LETTER = { added: "A", deleted: "D", renamed: "R", modified: "M", edit: "M", update: "M", add: "A", delete: "D", untracked: "U" };
function fileRow(path, status, onclick) {
  const active = S.view.kind && S.view.path === path;
  return h("button", { class: "frow" + (active ? " active" : ""), onclick, "data-tip": path },
    h("span", { class: "st " + status }, STATUS_LETTER[status] || "M"),
    h("span", { class: "n" }, h("span", { class: "dir" }, dirOf(path)), base(path)),
    icon("chevron-right", "go"));
}

async function renderChangesTab(body) {
  const ws = S.meta.workspace;
  if (!body.childElementCount) body.append(h("div", { class: "pcard-empty" }, "Loading…"));
  let st;
  try { st = await api(`/api/git/status?workspace=${encodeURIComponent(ws)}`); } catch (e) { body.textContent = ""; body.append(h("div", { class: "callout error" }, icon("alert"), e.message)); return; }
  if (S.panelTab !== "changes" || !S.meta || S.meta.workspace !== ws) return;
  body.textContent = "";
  const refresh = h("button", { class: "icon-btn tiny", "data-tip": "Refresh", onclick: renderPanel }, icon("refresh"));
  const head = st.is_repo ? [st.branch ? h("span", { class: "mono" }, st.branch) : null, refresh] : [refresh];
  body.append(pcard(st.is_repo ? "Git changes" : "Changes", st.is_repo ? "branch" : "diff", head,
    !st.is_repo ? h("div", { class: "pcard-empty" }, "This folder isn't a Git repository, so only the files the agent reported are listed under Task.")
      : !st.changes.length ? h("div", { class: "pcard-empty" }, "Working tree is clean.")
        : h("div", { class: "pcard-body" }, st.changes.map((c) => fileRow(c.path, c.status, () => showDiff(c.path))))));
  if (S.view.kind) body.append(viewerBox());
}

async function renderFilesTab(body) {
  const ws = S.meta.workspace;
  const path = S.filesPath;
  let entries;
  try { entries = await api(`/api/fs/list?workspace=${encodeURIComponent(ws)}&path=${encodeURIComponent(path)}`); } catch (e) { body.textContent = ""; body.append(h("div", { class: "callout error" }, icon("alert"), e.message)); return; }
  if (S.panelTab !== "files" || !S.meta || S.meta.workspace !== ws) return;
  body.textContent = "";
  const crumbs = h("div", { class: "crumbs" }, h("a", { onclick: () => { S.filesPath = ""; renderPanel(); } }, base(ws)));
  let acc = "";
  for (const part of path.split("/").filter(Boolean)) {
    acc = acc ? acc + "/" + part : part;
    const target = acc;
    crumbs.append(h("span", {}, "/"), h("a", { onclick: () => { S.filesPath = target; renderPanel(); } }, part));
  }
  const size = (n) => (n == null ? "" : n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(1) + " MB");
  const rows = entries.map((e) => h("button", {
    class: "frow" + (S.view.kind === "file" && S.view.path === e.path ? " active" : ""),
    onclick: () => { if (e.dir) { S.filesPath = e.path; renderPanel(); } else showFile(e.path); },
  }, e.dir ? icon("folder", "dir-ic") : icon("file"), h("span", { class: "n" }, e.name), e.dir ? icon("chevron-right", "go") : h("span", { class: "size" }, size(e.size))));
  body.append(h("div", { class: "pcard" }, h("div", { class: "pcard-head" }, crumbs), entries.length ? h("div", { class: "pcard-body" }, rows) : h("div", { class: "pcard-empty" }, "Empty folder.")));
  if (S.view.kind) body.append(viewerBox());
}

function viewerBox() {
  const v = S.view;
  const pre = h("pre");
  let stats = null;
  if (v.loading) pre.append(h("span", { class: "ln plain meta" }, "Loading…"));
  else if (v.kind === "diff") {
    const lines = (v.text || "").split("\n");
    let a = 0, d = 0;
    if (!(v.text || "").trim()) pre.append(h("span", { class: "ln plain meta" }, "No differences."));
    else for (const l of lines) {
      const meta = /^(\+\+\+|---|diff |index |new file|deleted file|similarity|rename )/.test(l);
      const cls = meta ? "meta" : l.startsWith("@@") ? "hunk" : l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : "";
      if (cls === "add") a++;
      if (cls === "del") d++;
      pre.append(h("span", { class: "ln plain " + cls }, l || " "));
    }
    stats = h("span", { class: "stats-mini" }, h("span", { class: "a" }, "+" + a), h("span", { class: "d" }, "−" + d));
  } else {
    if (v.binary) pre.append(h("span", { class: "ln plain meta" }, "Binary file, not shown."));
    else (v.text || "").replace(/\n$/, "").split("\n").forEach((l) => pre.append(h("span", { class: "ln numbered" }, l || " ")));
    if (v.truncated) pre.append(h("span", { class: "ln plain meta" }, "… truncated at 1 MB"));
  }
  return h("div", { class: "viewer", id: "viewer" },
    h("div", { class: "viewer-head" },
      h("span", { class: "kind" }, v.kind === "diff" ? "Diff" : "File"),
      h("span", { class: "p", "data-tip": v.path }, v.path),
      stats,
      h("button", { class: "icon-btn tiny", "data-tip": "Close", onclick: () => { S.view = { kind: null }; renderPanel(); } }, icon("x"))),
    pre);
}

async function showDiff(path) {
  if (!S.meta) return;
  if (S.panelTab === "files") S.panelTab = "changes";
  S.view = { kind: "diff", path, loading: true };
  ensurePanel();
  await renderPanel();
  scrollViewer();
  try {
    const r = await api(`/api/git/diff?workspace=${encodeURIComponent(S.meta.workspace)}&path=${encodeURIComponent(path)}`);
    S.view = { kind: "diff", path: r.path, text: r.diff };
  } catch (e) {
    S.view = { kind: "diff", path, text: "" };
    toast(e.message, true);
  }
  await renderPanel();
  scrollViewer();
}

async function showFile(path) {
  S.view = { kind: "file", path, loading: true };
  await renderPanel();
  try {
    const r = await api(`/api/fs/file?workspace=${encodeURIComponent(S.meta.workspace)}&path=${encodeURIComponent(path)}`);
    S.view = { kind: "file", path, text: r.content, binary: r.binary, truncated: r.truncated };
  } catch (e) {
    toast(e.message, true);
    S.view = { kind: null };
  }
  await renderPanel();
  scrollViewer();
}
function scrollViewer() {
  const v = $("#viewer");
  if (v) v.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function ensurePanel() {
  const app = $("#app");
  app.classList.remove("panel-hidden");
  if (window.innerWidth <= 1080) app.classList.add("panel-open");
}
function togglePanel() {
  const app = $("#app");
  if (app.classList.contains("home")) return;
  if (window.innerWidth <= 1080) app.classList.toggle("panel-open");
  else { app.classList.toggle("panel-hidden"); store.set("panelHidden", app.classList.contains("panel-hidden")); }
  $("#toggle-panel").classList.toggle("on", !app.classList.contains("panel-hidden"));
}

/* =====================================================================
   Settings
   ===================================================================== */
async function openSettings() {
  await Promise.all([loadSettings(), loadProviders(false)]);
  openModal("Settings", (body) => {
    body.append(h("div", { class: "info-box" }, icon("lock"), h("span", {},
      h("b", {}, "Supergravity uses the sign-ins already on this computer. "),
      "It runs each agent's own command-line tool, which uses its own login. Supergravity never reads or copies those tokens. An API key is used only for an agent you switch to “API key” below, and is kept in Supergravity's settings file, readable only by you.")));
    for (const p of providers()) body.append(providerSection(p));
    body.append(workspaceSection());
    for (const a of (S.detection && S.detection.desktop_apps) || []) if (a.installed) body.append(h("div", { class: "info-box" }, icon("laptop"), h("span", {}, h("b", {}, a.name + " is installed. "), a.note)));
    body.append(h("div", { class: "modal-actions", style: "justify-content:space-between;align-items:center" },
      h("span", { class: "small faint" }, "Changes apply to the next message each agent gets."),
      h("button", { class: "btn small", onclick: async () => { await loadProviders(true); openSettings(); } }, icon("refresh"), "Check again")));
  });
}

function providerSection(p) {
  const ps = (S.settings && S.settings.providers[p.kind]) || {};
  let source = ps.source || "subscription";
  const keyInput = h("input", { type: "password", class: "input mono", placeholder: ps.has_api_key ? "A key is saved. Type to replace it." : keyPlaceholder(p.kind), autocomplete: "off", spellcheck: "false" });
  const binInput = h("input", { type: "text", class: "input mono", placeholder: p.binary || "Found automatically", value: ps.binary || "", spellcheck: "false" });
  const modelInput = h("input", { type: "text", class: "input mono", placeholder: "default", value: ps.default_model || "", spellcheck: "false" });
  const seg = h("div", { class: "segmented", role: "radiogroup" });
  const keyLabel = h("label", {}, "API key");
  const keyRow = h("div", { class: "key-wrap" }, keyInput, ps.has_api_key ? h("button", { class: "btn", onclick: () => save({ api_key: "" }) }, "Remove") : null);
  const help = h("div", { class: "help" });
  const drawSeg = () => {
    seg.textContent = "";
    for (const [k, label] of [["subscription", "Use my sign-in"], ["api_key", "Use an API key"]]) {
      seg.append(h("button", { class: "seg" + (source === k ? " active" : ""), role: "radio", "aria-checked": source === k ? "true" : "false", onclick: () => { source = k; drawSeg(); } }, icon(k === "subscription" ? "user" : "key"), label));
    }
    keyLabel.hidden = keyRow.hidden = source !== "api_key";
    help.textContent = source === "subscription"
      ? (p.logged_in ? `Signed in${p.auth_method ? " with " + p.auth_method : ""}${p.account ? " as " + p.account : ""}. API keys in your shell are ignored.` : `Not signed in yet. Run ${p.login_command} once in a terminal.`)
      : (ps.has_api_key ? "A key is saved. Usage is billed to your API account." : "Usage is billed to your API account, not your plan.");
  };
  drawSeg();
  const save = async (extra = {}) => {
    const upd = { source, binary: binInput.value, default_model: modelInput.value, ...extra };
    if (keyInput.value.trim() && extra.api_key === undefined) upd.api_key = keyInput.value.trim();
    try {
      S.settings = await api("/api/settings", { method: "PUT", body: { providers: { [p.kind]: upd } } });
      await loadProviders(false);
      toast(`${p.label} settings saved.`);
      openSettings();
    } catch (e) { toast(e.message, true); }
  };
  const pill = p.ready ? h("span", { class: "pill done" }, "Ready") : p.installed ? h("span", { class: "pill waiting" }, "Not signed in") : h("span", { class: "pill idle" }, "Not installed");
  return h("section", { class: "prov-section" },
    h("div", { class: "prov-section-head" },
      h("span", { class: "conn-logo" }, icon(p.kind === "claude" ? "bot" : "terminal")),
      h("div", { class: "who" }, h("b", {}, p.label), h("span", {}, p.binary ? `${p.version ? p.version.replace(/\s*\(.*\)$/, "") + " · " : ""}${p.binary}` : `Install with: ${p.install_command}`)),
      pill),
    h("div", { class: "form-grid" },
      h("label", {}, "Sign-in"), seg, help,
      keyLabel, keyRow,
      h("label", {}, "Default model"), modelInput,
      h("label", {}, "CLI path"), binInput),
    h("div", { class: "prov-section-foot" },
      h("span", { class: "note" }, icon(p.supports_approvals ? "shield" : "info"), p.supports_approvals ? "Tool approvals appear in Supergravity." : "No approval prompts; the mode sets its sandbox."),
      h("button", { class: "btn silver small", onclick: () => save() }, "Save")));
}
const keyPlaceholder = (k) => ({ claude: "sk-ant-…", codex: "sk-…", gemini: "AIza…" }[k] || "API key");

function workspaceSection() {
  const list = h("div", { class: "pcard-body", style: "padding-top:4px" });
  if (!S.workspaces.length) list.append(h("div", { class: "faint small", style: "padding:4px 0 2px" }, "No workspaces yet."));
  for (const w of S.workspaces) {
    list.append(h("div", { class: "frow", style: "cursor:default" }, folder(w), h("span", { class: "n mono", "data-tip": w }, w),
      h("button", { class: "icon-btn tiny danger", "data-tip": "Remove from Supergravity (the folder stays)", onclick: async () => {
        try { await api("/api/workspaces", { method: "DELETE", body: { path: w } }); await loadWorkspaces(); openSettings(); } catch (e) { toast(e.message, true); }
      } }, icon("x"))));
  }
  return h("section", { class: "prov-section" },
    h("div", { class: "prov-section-head" }, h("span", { class: "conn-logo" }, icon("folder")), h("div", { class: "who" }, h("b", {}, "Workspaces"), h("span", {}, "Folders agents can work in")),
      h("button", { class: "btn small", onclick: () => addWorkspaceFlow(() => openSettings()) }, icon("plus"), "Add folder")),
    list);
}

/* =====================================================================
   Data loading
   ===================================================================== */
async function loadProviders(refresh) {
  try {
    S.detection = await api(refresh ? "/api/providers/refresh" : "/api/providers", { method: refresh ? "POST" : "GET" });
  } catch (e) { toast(e.message, true); }
  renderSideFoot();
  if (!S.current) renderHome(); else renderConvHead();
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
  if (!S.current) renderHome();
}
function upsertConv(meta) {
  const i = S.convs.findIndex((c) => c.id === meta.id);
  if (i >= 0) S.convs[i] = meta; else S.convs.unshift(meta);
  S.convs.sort((a, b) => b.updated_at - a.updated_at);
}

let homeTimer = null;
function renderHomeSoon() {
  clearTimeout(homeTimer);
  homeTimer = setTimeout(() => { if (!S.current) { renderStats(); renderRecent(); renderGreetingOnly(); } }, 120);
}
function renderGreetingOnly() {
  // Keep the launcher (and whatever is being typed) untouched; refresh the rest.
  const p = $("#home-prompt");
  const v = p.value, s = p.selectionStart, e = p.selectionEnd, focused = document.activeElement === p;
  renderHome();
  p.value = v;
  if (focused) { p.focus(); p.setSelectionRange(s, e); }
}

function connectInbox() {
  streamSSE("/api/inbox/stream", (ev, data) => {
    if (ev === "resync") return loadConvs();
    const msg = JSON.parse(data);
    if (msg.type === "conversation") {
      const prevStatus = (S.convs.find((c) => c.id === msg.meta.id) || {}).status;
      upsertConv(msg.meta);
      if (msg.meta.id === S.current) {
        const prev = S.meta && S.meta.status;
        S.meta = msg.meta;
        renderConvHead();
        if (prev !== msg.meta.status) { renderTimeline(false); renderPanelSoon(); }
        if (msg.meta.unread && document.hasFocus()) api(`/api/conversations/${msg.meta.id}`, { method: "PATCH", body: { unread: false } }).catch(() => {});
      } else if (msg.meta.status === "waiting" && prevStatus !== "waiting") {
        const id = msg.meta.id;
        toast(`“${msg.meta.title}” needs your approval.`, "info", { label: "Open", run: () => openConv(id) });
      }
      renderList();
      renderHomeSoon();
    } else if (msg.type === "usage") {
      S.usage = msg.usage;
      renderSideFoot();
    } else if (msg.type === "deleted") {
      S.convs = S.convs.filter((c) => c.id !== msg.id);
      if (S.current === msg.id) showHome();
      renderList();
      renderHomeSoon();
    }
  }, () => setTimeout(connectInbox, 2000));
}

async function patchConv(body) {
  try {
    const m = await api(`/api/conversations/${S.current}`, { method: "PATCH", body });
    S.meta = m;
    upsertConv(m);
    renderConvHead();
    renderList();
    renderPanel();
    return m;
  } catch (e) { toast(e.message, true); }
}

/* =====================================================================
   Wiring
   ===================================================================== */
function autosize(t) {
  t.style.height = "auto";
  t.style.height = Math.min(260, t.scrollHeight) + "px";
}
const typing = (el) => el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);

function wire() {
  hydrateIcons();
  // mobile menu buttons
  for (const bar of $$(".topbar")) {
    bar.firstElementChild.prepend(h("button", { class: "icon-btn menu-btn", "aria-label": "Menu", onclick: () => $("#app").classList.toggle("side-open") }, icon("menu")));
  }
  // panel close (narrow screens)
  $(".panel-top").append(h("button", { class: "icon-btn", "data-tip": "Hide panel", "data-keys": "Ctrl B", "aria-label": "Hide panel", onclick: togglePanel }, icon("x")));
  if (store.get("panelHidden", false)) $("#app").classList.add("panel-hidden");
  $("#toggle-panel").classList.toggle("on", !$("#app").classList.contains("panel-hidden"));

  $("#brand").onclick = openSettings;
  $("#new-agent").onclick = showHome;
  $("#side-add-ws").onclick = () => addWorkspaceFlow((w) => { S.home.workspace = w; store.set("workspace", w); if (!S.current) renderLauncher(); });
  $("#search").addEventListener("input", (e) => { S.query = e.target.value; renderList(); });
  $("#search").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.target.value = ""; S.query = ""; renderList(); e.target.blur(); } });
  for (const f of $$(".filter")) f.onclick = () => {
    S.filter = f.dataset.filter;
    for (const x of $$(".filter")) x.classList.toggle("active", x === f);
    renderList();
  };

  // launcher
  const hp = $("#home-prompt");
  hp.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); startAgent(); } });
  hp.addEventListener("input", () => autosize(hp));
  $("#launcher").addEventListener("click", (e) => { if (e.target.id === "launcher" || e.target.classList.contains("composer-bar")) hp.focus(); });
  $("#home-start").onclick = startAgent;
  $("#chip-workspace").onclick = (e) => workspaceMenu(e.currentTarget, S.home.workspace, (w) => { S.home.workspace = w; store.set("workspace", w); renderLauncher(); hp.focus(); });
  $("#chip-provider").onclick = (e) => providerMenu(e.currentTarget);
  $("#chip-model").onclick = (e) => {
    const kind = homeProvider();
    const defModel = S.settings && S.settings.providers && S.settings.providers[kind] && S.settings.providers[kind].default_model;
    const cur = S.home.model[kind] !== undefined ? S.home.model[kind] : defModel || "";
    modelMenu(e.currentTarget, kind, cur, (m) => { S.home.model[kind] = m; renderLauncher(); hp.focus(); });
  };
  $("#chip-mode").onclick = (e) => modeMenu(e.currentTarget, homeProvider(), S.home.mode, (m) => { S.home.mode = m; store.set("mode", m); renderLauncher(); hp.focus(); });
  for (const b of $$("#recent-seg .seg")) b.onclick = () => setRecent(b.dataset.recent);
  $("#recheck").onclick = async (e) => { const b = e.currentTarget; b.disabled = true; await loadProviders(true); b.disabled = false; toast("Checked installs and sign-ins again."); };

  // conversation
  for (const t of $$(".tab")) t.onclick = () => { S.panelTab = t.dataset.tab; renderPanel(); };
  const input = $("#composer-input");
  input.addEventListener("input", () => { autosize(input); updateSend(); });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage(); }
    if (e.key === "Escape" && isBusy(S.meta) && !Pop.anchor) { e.preventDefault(); stopAgent(); }
  });
  $("#send").onclick = sendMessage;
  $("#stop").onclick = stopAgent;
  $("#conv-model").onclick = (e) => modelMenu(e.currentTarget, S.meta.provider, S.meta.model || "", (m) => patchConv({ model: m }));
  $("#conv-mode").onclick = (e) => modeMenu(e.currentTarget, S.meta.provider, S.meta.mode, (m) => patchConv({ mode: m }));
  $("#conv-archive").onclick = async () => {
    const m = await patchConv({ archived: !S.meta.archived });
    if (m) toast(m.archived ? "Archived. Find it under Archived." : "Moved back to your agents.");
  };
  $("#conv-delete").onclick = async () => {
    const ok = await confirmModal({ title: "Delete this agent?", text: `“${S.meta.title}” and its history will be removed from Supergravity. Files it changed stay as they are.`, confirm: "Delete agent", danger: true });
    if (!ok) return;
    try { await api(`/api/conversations/${S.current}`, { method: "DELETE" }); toast("Agent deleted."); } catch (e) { toast(e.message, true); }
  };
  $("#conv-title").ondblclick = startRename;
  $("#crumb-ws").onclick = () => { S.panelTab = "files"; S.filesPath = ""; ensurePanel(); renderPanel(); };
  $("#toggle-panel").onclick = togglePanel;
  $("#open-settings").onclick = openSettings;
  $("#modal-close").onclick = closeModal;
  $("#modal").addEventListener("mousedown", (e) => { if (e.target.id === "modal") closeModal(); });

  document.addEventListener("keydown", (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === "Escape") {
      if (Pop.anchor) { closeMenu(true); return; }
      if (!$("#modal").hidden) { closeModal(); return; }
      if ($("#app").classList.contains("side-open")) { $("#app").classList.remove("side-open"); return; }
    }
    if (mod && e.key.toLowerCase() === "b") { e.preventDefault(); togglePanel(); return; }
    if (mod && e.key.toLowerCase() === "n" && !e.shiftKey) { e.preventDefault(); showHome(); return; }
    if (mod && e.key === ",") { e.preventDefault(); openSettings(); return; }
    if (!$("#modal").hidden || Pop.anchor) return;
    if (e.key === "/" && !typing(document.activeElement) && !mod) { e.preventDefault(); $("#search").focus(); return; }
    // approval shortcuts: 1–4 choose, Enter confirms (when not typing elsewhere)
    const card = $("#timeline .approval.live");
    if (card && !mod && !e.altKey && (!typing(document.activeElement) || card.contains(document.activeElement))) {
      if (document.activeElement && document.activeElement.tagName === "TEXTAREA") return;
      if (/^[1-4]$/.test(e.key)) { e.preventDefault(); card._choose(+e.key - 1); }
      else if (e.key === "Enter" && (document.activeElement === card || !typing(document.activeElement))) {
        if (document.activeElement && document.activeElement.tagName === "BUTTON" && document.activeElement !== card) return;
        e.preventDefault(); card._submit();
      }
    }
  });
  window.addEventListener("focus", () => {
    if (S.current && S.meta && S.meta.unread) api(`/api/conversations/${S.current}`, { method: "PATCH", body: { unread: false } }).catch(() => {});
  });
  // tapping the dimmed area closes the mobile drawer
  $("#app").addEventListener("click", (e) => { if (e.target.id === "app" && $("#app").classList.contains("side-open")) $("#app").classList.remove("side-open"); });
  setInterval(() => { renderList(); renderSideFoot(); if (!S.current) renderRecent(); }, 30000);
}

function gate(title, text) {
  document.body.innerHTML = "";
  document.body.append(h("div", { class: "gate" }, h("div", { class: "gate-card" },
    h("div", { class: "brand-mark", html: '<svg viewBox="0 0 32 32"><circle cx="16" cy="16" r="4.6" fill="currentColor"/><ellipse cx="16" cy="16" rx="12" ry="5.4" fill="none" stroke="currentColor" stroke-width="1.9" transform="rotate(-28 16 16)"/></svg>' }),
    h("h1", {}, title), h("p", {}, text))));
}

async function main() {
  if (!token()) return gate("Open Supergravity from its link", "Use the link Supergravity printed in your terminal when it started. It carries a one-time access token, so other websites can't reach your agents.");
  try {
    S.settings = await api("/api/settings");
  } catch (e) {
    return gate("Supergravity can't be reached", /401|token/i.test(e.message) ? "This link's access token is no longer valid. Restart Supergravity, or open the newest link it printed." : e.message);
  }
  wire();
  showHome();
  await Promise.all([loadWorkspaces(), loadConvs(), api("/api/usage").then((u) => (S.usage = u)).catch(() => {})]);
  renderSideFoot();
  connectInbox();
  await loadProviders(false);
}
main();
