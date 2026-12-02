"use strict";
const $ = (id) => document.getElementById(id);
const API = "/api/v1";
const STATE_LABEL = { DETECTED: "Detected", NEEDS_REVIEW: "Needs review", UNKNOWN: "Unknown",
                      MANUAL_CHECK_REQUIRED: "Manual check", NOT_DETECTED: "No visible damage" };
const LOST = "Lost connection to the server — this job is no longer being tracked. Reload the page once the server is reachable again.";
const STAGES = ["queued", "scene", "localization", "verification", "reporting", "analysis"];
let file = null, current = null, pollTimer = null, pollingId = null, clockTimer = null;
// One progress card, two possible jobs (a photo inspection and a video walkthrough can run at the same time):
// each job keeps its own state and the card is repainted for whichever job owns the current view.
const runState = { photo: { t0: 0 }, walk: { t0: 0 } };
let panelOwner = null;
const STAGE_LABEL = { queued: "Queued", scene: "Identifying visible areas", preprocessed: "Preparing the photo", localization: "Locating possible defects",
  verification: "Reviewing close-ups", validation: "Checking the evidence", reporting: "Assessing risk", analysis: "Preparing report" };
const PHOTO_NOTE = "Your results will appear here when the inspection is ready.";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const pill = (st) => `<span class="pill ${esc(st)}">${esc(STATE_LABEL[st] || st)}</span>`;
const icon = (name, size) => `<svg${size ? ` width="${size}" height="${size}"` : ""} aria-hidden="true"><use href="#i-${name}"/></svg>`;

// ---- API key: only needed when the server has auth on (health.auth) --------------------------
const KEY_LS = "pi_api_key";
let apiKey = "";
try { apiKey = localStorage.getItem(KEY_LS) || ""; } catch { /* storage blocked */ }
function setApiKey(k) {
  apiKey = String(k || "").trim();
  try { if (apiKey) localStorage.setItem(KEY_LS, apiKey); else localStorage.removeItem(KEY_LS); } catch { /* storage blocked */ }
}
// URL for <img src> / <a href> / <video src>: these cannot send headers, so the key goes in the query string.
function withKey(url) {
  url = String(url);
  if (!apiKey || !url.startsWith("/api/")) return url;
  return `${url}${url.includes("?") ? "&" : "?"}key=${encodeURIComponent(apiKey)}`;
}
// fetch() for the backend: `path` is relative to API ("/health") or absolute ("/api/..."); adds X-API-Key.
function api(path, opts = {}) {
  const headers = new Headers(opts.headers || {});
  if (apiKey) headers.set("X-API-Key", apiKey);
  return fetch(path.startsWith("/api/") ? path : API + path, { cache: "no-store", ...opts, headers });
}
function errText(r) {
  if (r.status === 401 || r.status === 403) return "Your session could not be verified. Sign in and try again.";
  if (r.status === 404) return "This record is no longer available.";
  if (r.status === 413) return "This file is too large. Choose a smaller file and try again.";
  if ([400, 415, 422].includes(r.status)) return "Check the file format and inspection details, then try again.";
  if (r.status === 429) return "Please wait a little before trying again.";
  return "The request could not be completed. Please try again.";
}
async function apiJson(path, opts) {
  const r = await api(path, opts);
  let j = null;
  try { j = await r.json(); } catch { /* empty or non-JSON body */ }
  if (!r.ok) throw Object.assign(new Error(errText(r, j)), { status: r.status });
  return j;
}
const listOf = (j) => Array.isArray(j) ? j : (j && (j.items || j.inspections || j.rows)) || [];

// ---- formatting helpers (risk, money, dates) -----------------------------------------------------
const GRADES = ["A", "B", "C", "D", "E"];
const gcls = (g) => GRADES.includes(g) ? g : "x";
const gradeBadge = (g) => g ? `<span class="gb g-${gcls(g)}" title="Condition grade ${esc(g)}">${esc(g)}</span>` : `<span class="gb g-x" title="Not graded">–</span>`;
const decisionCls = (d) => /^PROCEED WITH|CONDITION/i.test(d || "") ? "cond" : /^PROCEED/i.test(d || "") ? "go" : /^REFER/i.test(d || "") ? "refer" : "cond";
const decShort = (d) => String(d || "—").replace(/\s+-\s+/, " — ");
function money(v, cur) {
  if (v == null || v === "" || isNaN(v)) return "—";
  try { return new Intl.NumberFormat(undefined, { style: "currency", currency: cur || "USD", maximumFractionDigits: 0 }).format(v); }
  catch { return `${Math.round(v).toLocaleString()} ${cur || ""}`.trim(); }
}
const moneyRange = (a, b, cur) => a == null && b == null ? "—" : (b == null || a === b) ? money(a ?? b, cur) : `${money(a, cur)} – ${money(b, cur)}`;
const pctRange = (r) => Array.isArray(r) ? (r[0] === r[1] ? `${r[0]}%` : `${r[0]}% to ${r[1]}%`) : r == null ? "—" : `${r}%`;
function fmtDate(v, short) {
  if (v == null || v === "") return "";
  const d = new Date(typeof v === "number" && v < 1e12 ? v * 1000 : v);
  return isNaN(d) ? String(v) : d.toLocaleString(undefined, short ? { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }
    : { dateStyle: "medium", timeStyle: "short" });
}
const flagIcon = (lvl) => lvl === "high" || lvl === "medium"
  ? `<span class="flag ${lvl}" title="Evidence integrity: ${esc(lvl)}" aria-label="Evidence integrity ${esc(lvl)}">⚑</span>` : "";
const covPct = (c) => c == null ? null : typeof c === "object" ? c.inspectable_pct ?? null : c;
// Gemini answers: small, safe markdown subset - escape first, then headings, bullets (- * 1.), bold, italics, rules.
function mdLite(s) {
  let out = "", list = "";
  const inline = t => t.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, "$1<i>$2</i>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
  const close = () => { if (list) { out += `</${list}>`; list = ""; } };
  for (const raw of esc(s).split(/\r?\n/)) {
    let m;
    if ((m = raw.match(/^\s*[-*•]\s+(.*)$/)) || (m = raw.match(/^\s*\d+[.)]\s+(.*)$/))) {
      const kind = /^\s*\d/.test(raw) ? "ol" : "ul";
      if (list !== kind) { close(); out += `<${kind}>`; list = kind; }
      out += `<li>${inline(m[1])}</li>`; continue;
    }
    close();
    if ((m = raw.match(/^\s*#{1,6}\s+(.*)$/))) { out += `<p class="md-h"><b>${inline(m[1])}</b></p>`; continue; }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(raw)) { out += "<hr>"; continue; }
    if (raw.trim()) out += `<p>${inline(raw)}</p>`;
  }
  close();
  return out;
}

function toast(html, ms = 8000) {
  const t = $("toast"); t.innerHTML = html; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => { t.hidden = true; }, ms);
}

// ---- theme ---------------------------------------------------------------------------------------
const THEME_LS = "pi_theme";
const darkMQ = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
function effectiveTheme() {
  const t = document.documentElement.getAttribute("data-theme");
  return t === "dark" || t === "light" ? t : darkMQ && darkMQ.matches ? "dark" : "light";
}
function paintThemeBtn() {
  const next = effectiveTheme() === "dark" ? "light" : "dark";
  $("theme-btn").innerHTML = `${icon(next === "dark" ? "moon" : "sun")}<span>${next === "dark" ? "Dark" : "Light"} mode</span>`;
  $("theme-btn").setAttribute("aria-label", `Switch to ${next} theme`);
}
function toggleTheme() {
  const next = effectiveTheme() === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  try { localStorage.setItem(THEME_LS, next); } catch { /* storage blocked */ }
  paintThemeBtn();
}

// ---- init ------------------------------------------------------------------------------------------
async function init() {
  $("api-key").value = apiKey;
  $("api-key").onchange = () => { setApiKey($("api-key").value); refreshAll(); };
  paintThemeBtn();
  $("theme-btn").onclick = toggleTheme;
  if (darkMQ && darkMQ.addEventListener) darkMQ.addEventListener("change", paintThemeBtn);
  // Lists first, in parallel - they must not wait for (or fail with) the taxonomy request.
  health(); setInterval(health, 15000);
  loadHistory(); setInterval(() => loadHistory(), 30000);
  walks(); setInterval(walks, 20000);

  const drop = $("drop");
  drop.onclick = () => $("file").click();
  drop.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("file").click(); } };
  $("file").onchange = (e) => pick(e.target.files[0]);
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add("over"); };
  drop.ondragleave = () => drop.classList.remove("over");
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove("over"); pick(e.dataTransfer.files[0]); };
  $("inspect-form").onsubmit = submit;

  const wd = $("walk-drop");
  wd.onclick = () => $("walk-file").click();
  wd.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); $("walk-file").click(); } };
  wd.ondragover = (e) => { e.preventDefault(); wd.classList.add("over"); };
  wd.ondragleave = () => wd.classList.remove("over");
  wd.ondrop = (e) => {
    e.preventDefault(); wd.classList.remove("over");
    const f = e.dataTransfer.files[0];
    if (f && f.type.startsWith("video/")) { const dt = new DataTransfer(); dt.items.add(f); $("walk-file").files = dt.files; pickWalk(); }
  };
  $("walk-file").onchange = pickWalk;
  $("walk-form").onsubmit = submitWalk;

  document.querySelectorAll(".viewer-tabs button").forEach((b) => b.onclick = () => {
    document.querySelectorAll(".viewer-tabs button").forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-selected", x === b); });
    if (current) $("r-img").src = withKey(`${API}/inspection/${current.inspection_id}/image/${b.dataset.kind}?t=${Date.now()}`);
  });
  $("btn-summary").onclick = genSummary;
  $("ask-form").onsubmit = ask;
  $("suggest").querySelectorAll("button").forEach((b) => b.onclick = () => { $("ask-q").value = b.textContent; $("ask-form").requestSubmit(); });
  $("pf-refresh").onclick = portfolio;
  window.onhashchange = route;
  route();

  try {
    const tax = await apiJson("/taxonomy");
    for (const r of tax.rooms) $("room").add(new Option(r.label, r.key));
    for (const c of tax.components) $("component").add(new Option(c.label, c.key));
  } catch (e) { showError("Could not load inspection options. " + e.message); }
}

function refreshAll() { health(); walks(); loadHistory(); if (currentView === "dashboard") portfolio(); }

// ---- routing: #/dashboard, #/inspect, #/walkthroughs, #/inspection/INS-0001 -----------------------
let currentView = null, currentRouteId = null;
function parseRoute() {
  let h = decodeURIComponent(location.hash.replace(/^#\/?/, ""));
  if (/^INS-\d+$/i.test(h)) h = "inspection/" + h;            // legacy links (#INS-0006)
  if (h === "portfolio") h = "dashboard";
  const [view, id] = h.split("/");
  return { view: ["dashboard", "inspect", "walkthroughs", "inspection"].includes(view) ? view : "dashboard", id: id || null };
}
function go(hash) { if (location.hash !== hash) location.hash = hash; else route(); }

function route() {
  const r = parseRoute();
  const legacy = location.hash.replace(/^#\/?/, "");
  if (/^INS-\d+$/i.test(legacy) || legacy === "portfolio") { window.history.replaceState(null, "", `#/${r.view}${r.id ? "/" + r.id : ""}`); }
  if (r.view === "inspection" && !r.id) { go("#/dashboard"); return; }
  const changed = r.view !== currentView || r.id !== currentRouteId;
  currentView = r.view; currentRouteId = r.id;
  for (const v of ["dashboard", "inspect", "walkthroughs", "inspection"]) $("view-" + v).hidden = v !== r.view;
  for (const v of ["dashboard", "inspect", "walkthroughs"]) {
    const on = v === r.view || (v === "dashboard" && r.view === "inspection");
    $("nav-" + v).classList.toggle("on", on);
    if (on) $("nav-" + v).setAttribute("aria-current", "page"); else $("nav-" + v).removeAttribute("aria-current");
  }
  if (changed) window.scrollTo(0, 0);
  hideError();
  if (r.view === "dashboard") { portfolio(); renderRecent(); renderWalkCards(); }
  if (r.view === "walkthroughs") renderWalkCards();
  if (r.view === "inspection") openInspection(r.id);
  document.title = { dashboard: "Inspections", inspect: "New inspection", walkthroughs: "Video walkthroughs",
                     inspection: r.id || "Inspection" }[r.view] + " · Property Inspection AI";
  placeRunning();
}

// The shared progress card lives in whichever view owns the running job.
function placeRunning() {
  const run = $("running");
  let slot = null;
  if (pollingId === "upload" && currentView === "inspect") slot = "inspect-run-slot";
  else if (pollingId && pollingId === currentRouteId && currentView === "inspection") slot = "ins-run-slot";
  else if (watching && currentView === "walkthroughs") slot = "walk-run-slot";
  $("nav-inspect-live").hidden = !pollingId;
  $("nav-walk-live").hidden = !watching;
  if (!slot) { run.hidden = true; panelOwner = null; return; }
  const kind = slot === "walk-run-slot" ? "walk" : "photo";
  if (kind !== panelOwner) paintOwner(kind);
  if (run.parentElement.id !== slot) $(slot).appendChild(run);
  run.hidden = false;
}

function pick(f) {
  if (!f || !f.type.startsWith("image/")) return;
  file = f;
  const img = $("preview");
  img.src = URL.createObjectURL(f); img.hidden = false;
  $("drop").classList.add("has-file"); $("drop-ico").hidden = true;
  $("drop-text").textContent = f.name;
  $("drop-sub").textContent = `${(f.size / 1048576).toFixed(1)} MB · click to choose a different photo`;
  $("go").disabled = !!pollingId;
}

async function health() {
  const el = $("health");
  try {
    const response = await api("/health");
    if (!response.ok) throw new Error();
    const state = await response.json();
    $("key-box").hidden = !state.auth;
    el.textContent = "Online"; el.className = "health ok";
  } catch { el.textContent = "Offline"; el.className = "health bad"; }
}

// ---- photo inspection: submit, progress, polling ---------------------------------------------------
async function submit(e) {
  e.preventDefault();
  if (!file || pollingId) return;
  hideError();
  const fd = new FormData();
  fd.append("image", file);
  for (const k of ["room", "component", "property", "value", "tiled"]) {
    const v = $(k).value; if (v) fd.append($(k).name, v);
  }
  runState.photo.img = $("preview").src;
  pollingId = "upload";
  setStage("queued");
  startRunning();
  try {
    const ins = await apiJson("/inspect", { method: "POST", body: fd });
    pollingId = ins.inspection_id;
    current = null;
    showPendingHero(ins.inspection_id);
    go(`#/inspection/${ins.inspection_id}`);
    poll(ins.inspection_id);
  } catch (err) { stopRunning(); showError(err.message); }
}

function startRunning() {
  runState.photo = { t0: Date.now(), img: runState.photo.img, prog: null, stageText: "" };
  $("go").disabled = true; $("go").classList.add("busy"); $("go").lastChild.textContent = "Inspecting…";
  resetProgress();
  if (panelOwner === "photo") paintOwner("photo");
  placeRunning();
  startClock();
}

function paintOwner(kind) {
  panelOwner = kind;
  const st = runState[kind], walk = kind === "walk", v = $("run-vid");
  $("run-title").textContent = walk ? `Processing “${st.name || "walkthrough"}”` : "Inspecting photo";
  $("run-note").textContent = walk ? WALK_NOTE : PHOTO_NOTE;
  $("photo-steps").hidden = walk; $("walk-steps").hidden = !walk;
  $("run-img").hidden = walk;
  if (!walk && st.img && $("run-img").getAttribute("src") !== st.img) $("run-img").src = st.img;
  if (walk && st.videoUrl) { if (v.getAttribute("src") !== st.videoUrl) v.src = st.videoUrl; v.hidden = false; v.play().catch(() => {}); }
  else { v.hidden = true; v.pause(); }
  $("run-scan").hidden = walk && !st.videoUrl;
  $("run-stage").textContent = st.stageText || (walk ? "Starting" : "Queued");
  $("scan-tag").textContent = st.stageText || (walk ? "Processing" : "Reviewing photo");
  resetProgress();
  tickClock();
}

function setStageText(kind, txt) {
  runState[kind].stageText = txt;
  if (panelOwner === kind) { $("run-stage").textContent = txt; $("scan-tag").textContent = txt; }
}

const fmtDur = (s) => {
  s = Math.max(0, Math.round(s));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} min ${String(s % 60).padStart(2, "0")} s` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
};

function resetProgress() {
  $("run-bar").classList.remove("det");
  $("run-progress").textContent = "";
}

function tickClock() {
  if (panelOwner) $("run-elapsed").textContent = fmtDur((Date.now() - runState[panelOwner].t0) / 1000) + " elapsed";
}
function startClock() { if (!clockTimer) clockTimer = setInterval(tickClock, 1000); tickClock(); }
function stopClockIfIdle() { if (!pollingId && !watching) { clearInterval(clockTimer); clockTimer = null; } }

function stopRunning() {
  clearTimeout(pollTimer); pollingId = null; stopClockIfIdle();
  $("go").disabled = !file; $("go").classList.remove("busy"); $("go").lastChild.textContent = "Run inspection";
  runState.photo.prog = null;
  placeRunning();
}

function poll(id) {
  clearTimeout(pollTimer);
  pollingId = id;
  placeRunning();
  let fails = 0;
  const tick = async () => {
    if (pollingId !== id) return;
    try {
      const r = await api(`/inspection/${id}`);
      if (!r.ok) throw new Error(r.statusText);
      const ins = await r.json();
      fails = 0;
      if (ins.status === "done") {
        setStage("done"); stopRunning(); loadHistory();
        if (currentView === "inspection" && currentRouteId === id) render(ins);
        else toast(`Inspection <b>${esc(id)}</b> is ready — <a href="#/inspection/${esc(id)}">open results</a>`);
        return;
      }
      if (ins.status === "failed") { stopRunning(); showError("The photo could not be inspected. Check the image and try again."); loadHistory(); return; }
      setStage(ins.stage || "queued");

    } catch (e) {                       // server gone (stopped / crashed): stop the animation
      if (++fails >= 8) { stopRunning(); showError(LOST); return; }
    }
    pollTimer = setTimeout(tick, 1000);
  };
  tick();
}

function setStage(stage) {
  const idx = stage === "done" ? STAGES.length : Math.max(0, STAGES.indexOf(stage === "preprocessed" ? "scene" : stage));
  document.querySelectorAll("#photo-steps li").forEach((li, i) => {
    li.classList.toggle("done", i < idx); li.classList.toggle("active", i === idx);
  });
  const key = STAGES[Math.min(idx, STAGES.length - 1)];
  setStageText("photo", STAGE_LABEL[key] || "Processing photo");
}

function showPendingHero(id) {
  $("r-crumb").textContent = id; $("r-title").textContent = `Inspection ${id}`;
  $("r-meta").innerHTML = `<span>${icon("clock")}Processing — results appear here automatically</span>`;
  $("r-chips").innerHTML = ""; $("r-grade").hidden = true; $("results").hidden = true;
}

function openInspection(id) {
  if (current && current.inspection_id === id && current.status === "done") { $("results").hidden = false; markHistory(); return; }
  if (pollingId === id) { showPendingHero(id); placeRunning(); return; }
  load(id);
}

async function load(id) {
  showPendingHero(id);
  $("r-meta").innerHTML = `<span><span class="mini-spin"></span>Loading…</span>`;
  let ins;
  try { ins = await apiJson(`/inspection/${id}`); }
  catch (e) { if (currentRouteId === id) { showError(e.message); $("r-meta").textContent = "Not available."; } return; }
  if (currentRouteId !== id) return;
  if (ins.status === "done") render(ins);
  else if (ins.status === "failed") { showError("This inspection could not be completed. Start a new inspection to try again."); $("r-meta").textContent = "This inspection failed."; }
  else if (pollingId !== id) {
    if (pollingId && pollingId !== "upload") { showPendingHero(id); return; }
    showPendingHero(id);
    runState.photo.img = withKey(`${API}/inspection/${id}/image/original`);
    pollingId = id; startRunning(); poll(id);
  }
}

// ---- inspection detail -----------------------------------------------------------------------------
function render(ins) {
  current = ins;
  hideError();
  $("results").hidden = false;
  const risk = ins.risk || null;
  const cur = risk && risk.repair_cost && risk.repair_cost.currency;
  $("r-crumb").textContent = ins.inspection_id;
  $("r-title").textContent = ins.source_image || `${ins.room_label || "Room"} — ${ins.inspection_id}`;
  const meta = [
    [ "home", ins.room_label || "Room" ],
    ins.property_id ? [ "pin", `Property ${ins.property_id}` ] : null,
    ins.property_value ? [ "coin", `Value ${money(ins.property_value, cur)}` ] : null,
    ins.created_at ? [ "clock", fmtDate(ins.created_at) ] : null,
  ].filter(Boolean);
  $("r-meta").innerHTML = meta.map(([i, txt]) => `<span>${icon(i)}${esc(txt)}</span>`).join("");
  const dets = ins.detections || [], rejected = ins.rejected || [];
  const nDet = dets.filter((d) => d.state === "DETECTED").length, nRev = dets.filter((d) => d.state === "NEEDS_REVIEW" || d.state === "UNKNOWN").length;
  const ig = ins.integrity;
  $("r-chips").innerHTML = [
    nDet ? `<span class="pill DETECTED">${nDet} detected</span>` : "",
    nRev ? `<span class="pill NEEDS_REVIEW">${nRev} needs review</span>` : "",
    (ins.manual_checks || []).length ? `<span class="pill MANUAL_CHECK_REQUIRED">${ins.manual_checks.length} manual check${ins.manual_checks.length > 1 ? "s" : ""}</span>` : "",
    !dets.length ? `<span class="pill NOT_DETECTED">No visible damage</span>` : "",
    risk && risk.risk_level ? `<span class="lvl ${esc(risk.risk_level)}">${esc(risk.risk_level)} risk</span>` : "",
    ig ? (IG_BADGE[ig.level] ? `<span class="ig ${esc(ig.level)}">${icon("shield", 12)} ${IG_BADGE[ig.level]}</span>` : `<span class="ig ok">Evidence OK</span>`) : "",
  ].join("");
  $("r-grade").hidden = !risk;
  if (risk) $("r-grade").innerHTML = `<div class="grade-big g-${gcls(risk.grade)}" aria-label="Condition grade ${esc(risk.grade || "?")}">${esc(risk.grade || "?")}</div>
    <div><div class="gl">Condition grade</div><div class="gs">${esc(risk.condition_score ?? "—")}<small> / 100</small></div><div class="gl">${esc(risk.grade_label || "")}</div></div>`;
  $("r-decision").innerHTML = risk ? decisionHtml(risk) : "";

  const q = ins.image_quality;
  $("quality").hidden = !(q && q.warnings && q.warnings.length);
  if (q && q.warnings) $("quality").textContent = "Image quality: " + q.warnings.join(" ");
  document.querySelectorAll(".viewer-tabs button").forEach((x) => { x.classList.toggle("on", x.dataset.kind === "annotated"); x.setAttribute("aria-selected", x.dataset.kind === "annotated"); });
  const base = `${API}/inspection/${ins.inspection_id}`;
  $("r-img").src = withKey(`${base}/image/annotated?t=${Date.now()}`);
  $("btn-report").href = withKey(`${base}/report?format=html`);
  $("btn-text").href = withKey(`${base}/report?format=txt`);

  $("risk-card").hidden = !risk;
  $("risk").innerHTML = risk ? riskHtml(risk) : "";
  $("integrity-card").hidden = !ig;
  $("integrity").innerHTML = ig ? integrityHtml(ig) : "";
  resetAsk(ins);
  paintAnalysis(ins);

  $("issues-count").textContent = dets.length ? `· ${dets.length}` : "";
  $("issues").innerHTML = dets.length ? dets.map((d) => issueHtml(d, base)).join("")
    : `<div class="empty-state">${icon("check", 22)}<br>No visible defects were confirmed.${rejected.length
      ? ` ${rejected.length} candidate${rejected.length > 1 ? "s were" : " was"} rejected by verification.` : ""}</div>`;

  $("components").innerHTML = (ins.components || []).map((c) =>
    `<tr><td class="cell-main">${esc(c.label)}</td><td>${esc(c.visible_summary)}</td><td>${pill(c.visible_state)}</td></tr>`).join("")
    || `<tr><td colspan="3" class="empty-state">No components identified.</td></tr>`;
  const manual = ins.manual_checks || [], unknown = ins.unknown_items || [];
  $("manual").innerHTML = manual.length
    ? manual.map((m) => `<li>${pill("MANUAL_CHECK_REQUIRED")}<span><b>${esc(m.component_label)}</b> — ${esc(m.check)}${m.reason ? `<br><span class="muted small">${esc(m.reason)}</span>` : ""}</span></li>`).join("")
    : `<li class="muted">None for the visible components.</li>`;
  $("unk-h").hidden = !unknown.length;
  $("unknown").innerHTML = unknown.map((u) => `<li>${esc(u)}</li>`).join("");

  $("disclaimer").textContent = ins.disclaimer || "";
  markHistory();
}

function secondOpinionHtml(v) {
  if (!v) return "";
  const ok = v.agrees === true, bad = v.agrees === false;
  const head = ok ? "Evidence review agrees" : bad ? "Evidence review disputes this" : "Evidence review inconclusive";
  const why = [v.description, bad && v.alternative ? `Likely: ${v.alternative}` : ""].filter(Boolean).map(esc).join(" · ");
  return `<div class="so ${ok ? "agree" : bad ? "dispute" : ""}"><span class="so-i" aria-hidden="true">${ok ? "✔" : bad ? "✖" : "?"}</span>
    <span><b>${head}</b>${why ? ` — ${why}` : ""}</span></div>`;
}

function issueHtml(d, base) {
  const no = esc(String(d.issue_id).split("-").pop());
  const sev = d.defect && d.defect.severity;
  return `<article class="issue ${esc(d.state)}">
    <a href="${esc(withKey(`${base}/image/crop-${d.issue_id}`))}" target="_blank" rel="noopener"><img src="${esc(withKey(`${base}/image/crop-${d.issue_id}`))}" alt="Close-up of finding ${no}: ${esc(d.component_label)} ${esc(d.defect.label)}" loading="lazy"></a>
    <div style="min-width:0">
      <div class="issue-top"><h4><span class="no">#${no}</span>${esc(d.component_label)} · ${esc(d.defect.label)}</h4>
        <div class="chips">${pill(d.state)}${sev ? `<span class="chip sev ${esc(sev)}">${esc(sev)}</span>` : ""}</div></div>
      <p class="desc">${esc(d.description || "—")}</p>
      ${(d.review_reasons || []).length ? `<p class="why"><b>Why review:</b> ${esc(d.review_reasons.join(" "))}</p>` : ""}
      ${(d.professional_review || []).length ? `<p class="why"><b>Professional assessment:</b> ${esc(d.professional_review.join(", "))}</p>` : ""}
      ${secondOpinionHtml(d.validation)}
    </div></article>`;
}

// ---- Risk & valuation ----------------------------------------------------------------------------
function decisionHtml(risk) {
  const cls = decisionCls(risk.decision);
  const ico = cls === "go" ? "check" : cls === "refer" ? "refer" : "alert";
  const rc = risk.repair_cost || {};
  const loading = (risk.insurance || {}).premium_loading_pct;
  const why = [rc.low != null || rc.high != null ? `Repair cost ${moneyRange(rc.low, rc.high, rc.currency)}` : "",
    loading != null ? `premium loading ${loading > 0 ? "+" : ""}${loading}%` : "",
    risk.risk_level ? `${risk.risk_level} risk` : ""].filter(Boolean).join(" · ");
  return `<div class="decision ${cls}" role="status"><span class="dico">${icon(ico)}</span><span class="k">Underwriting decision</span>
    <b>${esc(decShort(risk.decision))}</b>${why ? `<span class="why">${esc(why)}</span>` : ""}</div>`;
}

function riskHtml(risk) {
  const rc = risk.repair_cost || {}, val = risk.valuation || {}, ins = risk.insurance || {};
  const mort = risk.mortgage || {}, ev = risk.evidence || {}, cur = rc.currency || "USD";
  const tile = (k, v, s) => `<div class="kpi"><div class="k">${k}</div><div class="v">${v}</div>${s ? `<div class="s">${s}</div>` : ""}</div>`;
  const ret = mort.repair_retention;
  const retTxt = typeof ret === "number" ? money(ret, cur) : typeof ret === "boolean" ? (ret ? "required" : "none") : ret ? esc(ret) : "";
  const valSub = [Array.isArray(val.impact_amount) ? "≈ " + moneyRange(val.impact_amount[0], val.impact_amount[1], cur) : "",
    Array.isArray(val.adjusted_value) ? "Adjusted " + moneyRange(val.adjusted_value[0], val.adjusted_value[1], cur) : "",
    val.basis ? esc(val.basis) : ""].filter(Boolean).join("<br>");
  const loading = ins.premium_loading_pct;
  const flags = (ev.integrity_flags || []).map((f) => typeof f === "string" ? f : f.message || f.code);
  const perils = ins.perils || [];
  const nFind = (x) => Array.isArray(x) ? x.length : x ?? "—";
  return `
    <div class="kpis compact">
      ${tile("Repair cost", moneyRange(rc.low, rc.high, cur))}
      ${tile("Valuation impact", pctRange(val.impact_pct), valSub)}
      ${tile("Premium loading", loading == null ? "—" : `${loading > 0 ? "+" : ""}${loading}%`)}
      ${tile("Collateral risk", esc(mort.collateral_risk || "—"), retTxt ? "Retention " + retTxt : "")}
      ${ev.coverage_pct != null || ev.complete != null ? tile("Evidence", ev.coverage_pct != null ? `${ev.coverage_pct}%` : ev.complete ? "Complete" : "Incomplete",
        ev.complete === false ? "more photos needed" : "") : ""}
    </div>
    ${flags.length ? `<div class="warn" style="margin-top:12px">Evidence integrity: ${flags.map(esc).join(" · ")}</div>` : ""}
    ${(risk.reasons || []).length ? `<h3 class="sec-h">Why this decision</h3><ul class="reasons">${risk.reasons.map((r) => `<li>${esc(r)}</li>`).join("")}</ul>` : ""}
    ${perils.length ? `<h3 class="sec-h">Insurance perils</h3><div class="tbl-wrap boxed"><table class="tbl perils"><thead><tr>
        <th>Peril</th><th class="num">Findings</th><th class="num">Risk pts</th><th class="num">Repair cost</th></tr></thead><tbody>
        ${perils.map((p) => `<tr><td><span class="cell-main">${esc(p.label || p.peril)}</span>${p.label && p.peril ? `<br><span class="cell-sub">${esc(p.peril)}</span>` : ""}</td>
          <td class="num">${esc(nFind(p.findings))}</td><td class="num">${esc(p.risk_points ?? "—")}</td>
          <td class="num">${Array.isArray(p.repair_cost) ? moneyRange(p.repair_cost[0], p.repair_cost[1], cur) : "—"}</td></tr>`).join("")}
      </tbody></table></div>` : ""}
    ${risk.disclaimer ? `<p class="disclaimer" style="margin-top:14px">${esc(risk.disclaimer)}</p>` : ""}`;
}

// ---- Evidence integrity --------------------------------------------------------------------------
const AUTH_LABEL = { real_photo: "Real camera photo", screen_photo: "Photo of a screen", rendering: "3D rendering / CGI",
                     ai_generated: "AI-generated image", unsure: "Unsure" };
const IG_BADGE = { high: "Possible fraud — refer", medium: "Check evidence", low: "Minor notes" };
function integrityHtml(g) {
  const flags = g.flags || [], lvl = g.level || (flags.length ? "low" : "none"), ex = g.exif || {};
  const match = (m) => {
    if (!m) return "";
    const id = typeof m === "string" ? m : m.inspection_id || m.id;
    const prop = typeof m === "object" && m.property_id ? ` (property ${esc(m.property_id)})` : "";
    return /^INS-/.test(id || "") ? ` — matches <a href="#/inspection/${esc(id)}">${esc(id)}</a>${prop}`
      : ` — matches ${esc(typeof m === "string" ? m : JSON.stringify(m))}`;
  };
  const camera = [ex.Make, ex.Model].filter(Boolean).join(" ");
  const kv = [["Authenticity", g.authenticity ? esc(AUTH_LABEL[g.authenticity] || g.authenticity) : ""],
    ["Camera", esc(camera)], ["Software", esc(ex.Software || "")], ["Taken", esc(ex.DateTimeOriginal || "")],
    ["Image hash", g.dhash ? `<code>${esc(g.dhash)}</code>` : ""]].filter((x) => x[1]);
  return `
    <div class="ig-head"><span class="ig ${IG_BADGE[lvl] ? esc(lvl) : "ok"}">${IG_BADGE[lvl] || "No integrity concerns"}</span>
      ${g.authenticity && g.authenticity !== "real_photo" ? `<span class="muted small">${esc(AUTH_LABEL[g.authenticity] || g.authenticity)}</span>` : ""}</div>
    ${flags.length ? `<ul class="flags">${flags.map((f) => `<li><span class="ig ${esc(f.level)}">${esc(f.level)}</span>
      <span style="flex:1;min-width:0">${esc(f.message)}${match(f.match)} <span class="muted small">${esc(f.code)}</span></span></li>`).join("")}</ul>`
      : `<p class="muted small" style="margin-top:10px">No duplicate across properties, no editing software, no screen / AI-image signs found.</p>`}
    ${kv.length ? `<dl class="kv">${kv.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join("")}</dl>` : ""}`;
}

// ---- Gemini analysis (auto after each inspection; regenerate on demand) ----------------------------
function paintAnalysis(ins) {
  renderAnalysis($("analysis"), ins.ai_analysis, {
    emptyText: "The inspection summary is not available yet.",
    onRegenerate: async () => {
      const id = ins.inspection_id;
      const j = await apiJson(`/inspection/${id}/analysis?refresh=true`, { method: "POST" });
      if (current && current.inspection_id === id) { current.ai_analysis = j.analysis; paintAnalysis(current); }
    },
  });
}

// ---- Ask Gemini (underwriting assistant) ---------------------------------------------------------
function busy(b, on, label) {
  b.disabled = on; b.classList.toggle("busy", on);
  const svg = b.querySelector("svg");
  b.textContent = label; if (svg && !on) b.prepend(svg);
}

function resetAsk(ins) {
  $("qa").innerHTML = ""; $("ask-err").hidden = true; $("ask-q").value = "";
  const s = ins.ai_summary && (typeof ins.ai_summary === "string" ? ins.ai_summary : ins.ai_summary.summary);
  $("summary").hidden = !s; $("summary").innerHTML = s ? mdLite(s) : "";
  $("btn-summary").hidden = !!s;
  busy($("btn-summary"), false, "Generate underwriter summary");
  $("suggest").hidden = false;
}

async function genSummary() {
  if (!current) return;
  const id = current.inspection_id, b = $("btn-summary");
  $("ask-err").hidden = true;
  busy(b, true, "Preparing summary…");
  try {
    const j = await apiJson(`/inspection/${id}/summary`, { method: "POST" });
    if (!current || current.inspection_id !== id) return;
    current.ai_summary = j.summary;
    $("summary").innerHTML = mdLite(j.summary || "(empty summary)"); $("summary").hidden = false; b.hidden = true;
  } catch (e) {
    if (current && current.inspection_id === id) { $("ask-err").textContent = e.message; $("ask-err").hidden = false; }
  } finally { busy(b, false, "Generate underwriter summary"); }
}

async function ask(e) {
  e.preventDefault();
  const q = $("ask-q").value.trim();
  if (!current || !q) return;
  const id = current.inspection_id;
  const item = document.createElement("div");
  item.className = "qa-item";
  item.innerHTML = `<div class="q">${esc(q)}</div><div class="a md"><span class="mini-spin"></span>Checking the inspection…</div>`;
  $("qa").appendChild(item);
  $("suggest").hidden = true;
  $("ask-q").value = ""; $("ask-q").disabled = true; busy($("ask-go"), true, "Ask");
  try {
    const j = await apiJson(`/inspection/${id}/ask`, { method: "POST", headers: { "Content-Type": "application/json" },
                                                      body: JSON.stringify({ question: q }) });
    item.querySelector(".a").innerHTML = mdLite(j.answer || "(no answer)");
  } catch (err) { item.querySelector(".a").innerHTML = `<span class="error">${esc(err.message)}</span>`; }
  finally { $("ask-q").disabled = false; busy($("ask-go"), false, "Ask"); $("ask-q").focus(); }
}

// ---- History (photo inspections) -----------------------------------------------------------------
// The list used to stay blank whenever the first request failed or was slow: it only started after the
// taxonomy request, errors were swallowed silently and the next try was 30 s later. Now it loads
// immediately, shows a loading / error state and retries quickly.
let histItems = null, histRetry = null;
async function loadHistory(attempt = 0) {
  clearTimeout(histRetry);
  try {
    histItems = listOf(await apiJson("/inspections"));
    renderHistory(); renderRecent();
  } catch (e) {
    if (!histItems) {
      const msg = `<li class="muted">Could not load inspections (${esc(e.message)}) — retrying…</li>`;
      $("history").innerHTML = msg;
      $("recent-rows").innerHTML = `<tr><td colspan="7" class="empty-state">Could not load inspections — retrying…</td></tr>`;
    }
    histRetry = setTimeout(() => loadHistory(attempt + 1), Math.min(15000, 2000 * (attempt + 1)));
  }
}
function renderHistory() {
  const items = histItems || [];
  $("hist-count").textContent = items.length ? `${items.length} total` : "";
  $("history").innerHTML = items.slice(0, 60).map((i) => `
    <li data-id="${esc(i.inspection_id)}" tabindex="0" title="${esc(i.decision || "")}">
      ${gradeBadge(i.grade)}
      <span class="h-main"><b>${esc(i.room || "Room")}${i.property_id ? ` <span class="muted" style="font-weight:400">· ${esc(i.property_id)}</span>` : ""}${flagIcon(i.integrity_level)}</b>
        <span class="muted">${esc(i.inspection_id)}${i.created_at ? " · " + esc(fmtDate(i.created_at, true)) : ""}</span></span>
      <span class="n">${i.status && i.status !== "done" ? esc(i.status) : findingsTxt(i)}</span>
      <button type="button" class="del-btn" data-del-ins="${esc(i.inspection_id)}" title="Delete this inspection" aria-label="Delete inspection ${esc(i.inspection_id)}">${icon("trash", 15)}</button></li>`).join("")
    || `<li class="muted">No inspections yet — upload a photo to start.</li>`;
  $("history").querySelectorAll("li[data-id]").forEach((li) => {
    li.onclick = () => go(`#/inspection/${li.dataset.id}`);
    li.onkeydown = (e) => { if (e.target === li && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); li.click(); } };
  });
  bindDeletes($("history"));
  markHistory();
}

// ---- Delete an inspection or a walkthrough (asks first; the server refuses while one is being processed) ----
async function removeItem(kind, id) {
  const what = kind === "walk"
    ? `walkthrough "${id}"?\n\nThis removes its 3D results page, the inspections of its keyframes, the uploaded video and the 3D build made for it.`
    : `inspection ${id}?\n\nThis removes its images, findings and reports.`;
  if (!confirm(`Delete ${what}\n\nThis cannot be undone.`)) return;
  try {
    await apiJson(kind === "walk" ? `/walkthrough/${encodeURIComponent(id)}` : `/inspection/${encodeURIComponent(id)}`, { method: "DELETE" });
    toast(`Deleted <b>${esc(id)}</b>.`, 4000);
    if (kind === "walk" && watching === id) watching = null;
    if (kind === "ins" && current && current.inspection_id === id && currentView === "inspection") go("#/inspect");
  } catch (e) {
    toast(`Could not delete <b>${esc(id)}</b>: ${esc(e.message)}`);
  }
  loadHistory(); walks(); portfolio();
}
function bindDeletes(root) {
  root.querySelectorAll("[data-del-walk], [data-del-ins]").forEach((b) => {
    b.onclick = (e) => {
      e.preventDefault(); e.stopPropagation();
      removeItem(b.dataset.delWalk ? "walk" : "ins", b.dataset.delWalk || b.dataset.delIns);
    };
  });
}
const findingsTxt = (i) => (i.n_detected || i.n_review) ? `${i.n_detected || 0} det · ${i.n_review || 0} rev` : "clean";
function markHistory() {
  $("history").querySelectorAll("li[data-id]").forEach((li) => li.classList.toggle("sel", !!current && li.dataset.id === current.inspection_id && currentView === "inspection"));
}
function renderRecent() {
  if (!histItems) return;
  $("recent-rows").innerHTML = histItems.slice(0, 8).map((i) => `<tr class="click" tabindex="0" data-id="${esc(i.inspection_id)}">
      <td>${gradeBadge(i.grade)}</td>
      <td><img class="record-thumb" alt="" loading="lazy" src="${esc(withKey(API + "/inspection/" + encodeURIComponent(i.inspection_id) + "/image/original"))}" onerror="this.hidden=true"><div class="cell-main">${esc(i.room || "Property photo")}</div><div class="cell-sub">${esc(i.inspection_id)} · ${esc(i.source_image || "")}</div></td>
      <td>${esc(i.property_id || "—")}</td>
      <td>${i.status && i.status !== "done" ? `<span class="chip">${esc(i.status)}</span>` : (i.n_detected || i.n_review)
        ? `${i.n_detected ? `<span class="pill DETECTED">${i.n_detected}</span> ` : ""}${i.n_review ? `<span class="pill NEEDS_REVIEW">${i.n_review}</span>` : ""}` : `<span class="muted">None</span>`}</td>
      <td>${i.decision ? `<span class="dec-txt ${decisionCls(i.decision)}">${esc(decShort(i.decision))}</span>` : "—"}</td>
      <td>${igCell(i.integrity_level)}</td>
      <td class="nowrap muted">${esc(fmtDate(i.created_at, true))}</td></tr>`).join("")
    || `<tr><td colspan="7" class="empty-state">No inspections yet.</td></tr>`;
  $("recent-rows").querySelectorAll("tr[data-id]").forEach((tr) => {
    tr.onclick = () => go(`#/inspection/${tr.dataset.id}`);
    tr.onkeydown = (e) => { if (e.key === "Enter") tr.click(); };
  });
}
const igCell = (l) => l && l !== "none" ? `<span class="ig ${esc(l)}">${esc(l)}</span>` : `<span class="ig ok">ok</span>`;

// ---- Portfolio / dashboard -------------------------------------------------------------------------
let pf = null, pfSort = { key: "created_at", dir: -1 }, pfBusy = false;
const PF_COLS = [["kind", "Type"], ["property_id", "Property"], ["label", "Record"], ["created_at", "Date"], ["grade", "Grade"],
  ["condition_score", "Score"], ["risk_level", "Risk"], ["decision", "Decision"], ["repair_high", "Repair cost"],
  ["valuation_pct", "Value impact"], ["integrity_level", "Integrity"], ["coverage_pct", "Coverage"]];

async function portfolio() {
  if (pfBusy) return;
  pfBusy = true;
  $("pf-err").hidden = true;
  if (!pf) $("pf-kpis").innerHTML = ["Records", "Repair exposure", "Referred", "Integrity-flagged"].map((k) =>
    `<div class="kpi"><div class="k">${k}</div><div class="v muted">…</div></div>`).join("");
  busy($("pf-refresh"), true, "Refresh");
  try { pf = await apiJson("/portfolio"); renderPortfolio(); }
  catch (e) { $("pf-err").textContent = "Cannot load portfolio: " + e.message; $("pf-err").hidden = false; }
  finally { busy($("pf-refresh"), false, "Refresh"); pfBusy = false; }
}

function renderPortfolio() {
  const p = pf || {}, rows = p.rows || [], ex = p.repair_exposure || {}, cur = ex.currency || "USD";
  const byDec = p.by_decision || {}, byGrade = p.by_grade || {}, byRisk = p.by_risk_level || {};
  const n = p.n ?? rows.length;
  const referred = Object.entries(byDec).filter(([k]) => /^REFER/i.test(k)).reduce((a, [, c]) => a + c, 0);
  const nPhoto = rows.filter((r) => r.kind === "photo").length, nWalk = rows.filter((r) => r.kind === "walkthrough").length;
  const pct = (a) => n ? `${Math.round(100 * a / n)}% of records` : "";
  const tile = (ico, tone, k, v, s) => `<div class="kpi"><div class="k"><span class="ico ${tone}">${icon(ico)}</span>${k}</div><div class="v">${v}</div>${s ? `<div class="s">${s}</div>` : ""}</div>`;
  $("pf-kpis").innerHTML = tile("home", "", "Inspected records", esc(n), `${nPhoto} photo · ${nWalk} video`) +
    tile("coin", "amber", "Repair exposure", moneyRange(ex.low, ex.high, cur), "low – high estimate, whole book") +
    tile("refer", "red", "Referred", esc(referred), pct(referred) || "decision = REFER") +
    tile("shield", "", "Integrity-flagged", esc(p.integrity_flagged ?? 0), "possible fraud / weak evidence");

  const max = Math.max(1, ...GRADES.map((g) => byGrade[g] || 0));
  $("pf-grades").innerHTML = GRADES.map((g) => `<div class="gbar"><span class="gb g-${g}">${g}</span>
    <div class="track" role="img" aria-label="Grade ${g}: ${byGrade[g] || 0}"><i class="g-${g}" style="width:${(100 * (byGrade[g] || 0) / max).toFixed(1)}%"></i></div><b>${byGrade[g] || 0}</b></div>`).join("");

  const LVL = [["Low", "c-ok"], ["Moderate", "c-rev"], ["Medium", "c-rev"], ["High", "c-det"], ["Critical", "c-det"]];
  const riskKeys = Object.keys(byRisk).sort((a, b) => LVL.findIndex((x) => x[0] === a) - LVL.findIndex((x) => x[0] === b));
  const tot = riskKeys.reduce((a, k) => a + byRisk[k], 0) || 1;
  const lc = (k) => (LVL.find((x) => x[0] === k) || [0, "c-mute"])[1];
  $("pf-risk").innerHTML = riskKeys.length ? `<div class="stackbar" role="img" aria-label="Risk level breakdown">${riskKeys.map((k) =>
      `<i class="${lc(k)}" style="width:${(100 * byRisk[k] / tot).toFixed(1)}%" title="${esc(k)}: ${byRisk[k]}"></i>`).join("")}</div>
    <ul class="legend-list">${riskKeys.map((k) => `<li><span class="sw ${lc(k)}"></span>${esc(k)}<b>${byRisk[k]}</b><span class="pct">${Math.round(100 * byRisk[k] / tot)}%</span></li>`).join("")}</ul>`
    : `<div class="empty-state">No graded records yet.</div>`;

  const decs = Object.entries(byDec).sort((a, b) => b[1] - a[1]);
  const dmax = Math.max(1, ...decs.map(([, c]) => c));
  const dc = (k) => ({ go: "c-ok", cond: "c-rev", refer: "c-det" }[decisionCls(k)]);
  $("pf-dec").innerHTML = decs.map(([k, c]) => `<div class="dec-bar"><div class="top"><span title="${esc(k)}">${esc(decShort(k))}</span><b>${c}</b></div>
      <div class="track"><i class="${dc(k)}" style="width:${(100 * c / dmax).toFixed(1)}%"></i></div></div>`).join("")
    || `<div class="empty-state">No decisions yet.</div>`;

  const { key, dir } = pfSort;
  const val = (r) => { const v = key === "coverage_pct" ? covPct(r[key]) : r[key]; return Array.isArray(v) ? v[0] : v; };
  const sorted = rows.slice().sort((a, b) => {
    const x = val(a), y = val(b);
    if (x == null && y == null) return 0; if (x == null) return 1; if (y == null) return -1;
    return (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))) * dir;
  });
  $("pf-head").innerHTML = `<tr>${PF_COLS.map(([k, l]) =>
    `<th data-k="${k}" tabindex="0" aria-sort="${k === key ? (dir > 0 ? "ascending" : "descending") : "none"}" class="${k === key ? "sorted" + (dir > 0 ? " asc" : "") : ""}${["condition_score", "repair_high", "valuation_pct", "coverage_pct"].includes(k) ? " num" : ""}">${l}</th>`).join("")}</tr>`;
  $("pf-head").querySelectorAll("th").forEach((th) => {
    th.onclick = () => {
      pfSort = { key: th.dataset.k, dir: pfSort.key === th.dataset.k ? -pfSort.dir : (th.dataset.k === "created_at" ? -1 : 1) };
      renderPortfolio();
    };
    th.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); th.click(); } };
  });
  $("pf-rows").innerHTML = sorted.map((r) => {
    const cov = covPct(r.coverage_pct);
    return `<tr class="click" tabindex="0" data-kind="${esc(r.kind)}" data-id="${esc(r.id)}">
    <td><span class="type-ico">${r.kind === "walkthrough" ? `${icon("video")}Video` : `${icon("camera")}Photo`}</span></td><td>${esc(r.property_id || "—")}</td>
    <td><div class="cell-main" style="max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.label || r.id)}</div><div class="cell-sub">${esc(r.id)}</div></td>
    <td class="nowrap muted">${esc(fmtDate(r.created_at, true))}</td>
    <td>${gradeBadge(r.grade)}</td><td class="num">${esc(r.condition_score ?? "—")}</td>
    <td>${r.risk_level ? `<span class="lvl ${esc(r.risk_level)}">${esc(r.risk_level)}</span>` : "—"}</td>
    <td><span class="dec-txt ${decisionCls(r.decision)}" title="${esc(r.decision || "")}">${esc(String(r.decision || "—").split(" - ")[0])}</span></td>
    <td class="num">${moneyRange(r.repair_low, r.repair_high, cur)}</td><td class="num">${pctRange(r.valuation_pct)}</td>
    <td>${igCell(r.integrity_level)}</td>
    <td class="num">${cov != null ? esc(cov) + "%" : "—"}</td></tr>`;
  }).join("") || `<tr><td colspan="${PF_COLS.length}" class="empty-state">No inspections yet.</td></tr>`;
  $("pf-rows").querySelectorAll("tr[data-id]").forEach((tr) => {
    tr.onclick = () => {
      if (tr.dataset.kind === "walkthrough") window.open(`/walkthroughs/${encodeURIComponent(tr.dataset.id)}/`, "_blank", "noopener");
      else go(`#/inspection/${tr.dataset.id}`);
    };
    tr.onkeydown = (e) => { if (e.key === "Enter") tr.click(); };
  });
}

// ---- Walkthroughs ----------------------------------------------------------------------------------
let watching = null, walkItems = null;
const WALK_STEPS = ["upload", "slam", "coverage", "ai", "render"];
const WALK_NOTE = "You can review other inspections while this walkthrough is processing.";

async function walks() {
  try {
    walkItems = listOf(await apiJson("/walkthroughs"));
    renderWalkCards();
    // Re-attach to a walkthrough that is still processing (page reload, second tab, ...).
    const run = walkItems.find((w) => ["queued", "uploading", "running"].includes(w.status));
    if (run && !watching) watchWalk(run.name);
  } catch {                             // offline: don't leave stale "running" spinners in the list
    document.querySelectorAll("#walks .mini-spin, #dash-walks .mini-spin").forEach((x) => x.remove());
    document.querySelectorAll(".wcard.running .wstat-status").forEach((x) => { x.textContent = "server offline"; });
  }
}

function walkCardHtml(w) {
  if (!w.url && !["queued", "uploading", "running"].includes(w.status)) {     // failed run: follow its log, or delete it
    return `<div class="wcard running">
      <div class="wthumb">${icon("video", 28)}<button type="button" class="del-btn" data-del-walk="${esc(w.name)}" title="Delete this walkthrough" aria-label="Delete walkthrough ${esc(w.name)}">${icon("trash", 15)}</button></div>
      <div class="wbody"><h3>${esc(w.name)}</h3><button type="button" class="ghost" data-walk="${esc(w.name)}" style="align-self:flex-start"><span class="wstat-status">${esc(w.status)}</span> — view status</button></div></div>`;
  }
  if (!w.url) {
    return `<button type="button" class="wcard running" data-walk="${esc(w.name)}" style="text-align:left;font:inherit;padding:0;background:var(--surface);color:var(--text)">
      <div class="wthumb">${w.status === "running" ? `<span><span class="mini-spin"></span>Processing…</span>` : icon("video", 28)}</div>
      <div class="wbody"><h3>${esc(w.name)}</h3><span class="muted small wstat-status">${esc(w.status)} — click to follow progress</span></div></button>`;
  }
  const cov = covPct(w.coverage);
  const nf = Array.isArray(w.findings) ? w.findings.length : w.findings ?? 0;
  const gABC = GRADES.includes(w.grade) && w.grade_label ? w.grade : "";      // defect grade A - E from the detector
  return `<a class="wcard${gABC ? " gc-" + gABC : ""}" href="${esc(w.url)}" target="_blank" rel="noopener" aria-label="Open 3D walkthrough ${esc(w.name)}">
    <div class="wthumb"><img src="${esc(w.url)}coverage_map.png" alt="Coverage map of ${esc(w.name)}" loading="lazy" onerror="this.remove()">
      ${w.grade && !gABC ? gradeBadge(w.grade) : ""}<span class="badge3d">3D · ${esc(w.duration_s != null ? Math.round(w.duration_s) + " s" : "video")}</span>
      <button type="button" class="del-btn" data-del-walk="${esc(w.name)}" title="Delete this walkthrough" aria-label="Delete walkthrough ${esc(w.name)}">${icon("trash", 15)}</button></div>
    ${gABC ? `<div class="wgrade gc-${gABC}"><span class="gb g-${gABC}">${gABC}</span><div><b>Grade ${gABC}</b><span class="t">${esc(w.grade_label)}</span></div></div>` : ""}
    <div class="wbody">
      <div style="display:flex;justify-content:space-between;gap:8px;align-items:center"><h3>${esc(w.name)} <span class="mode-tag">${w.mode === "lite" ? "Standard" : w.mode === "check" ? "Coverage check" : "Detailed"}</span></h3>${icon("ext", 15)}</div>
      ${w.mode === "check" ? `<span class="dec-txt ${w.complete ? "go" : "refer"}" style="align-self:flex-start">${w.complete ? "Coverage complete" : `${esc(w.gaps)} area(s) to film again`}</span>` : ""}
      ${w.decision && !gABC ? `<span class="dec-txt ${decisionCls(w.decision)}" style="align-self:flex-start">${esc(decShort(w.decision))}</span>` : ""}
      <div class="wstats"><div><div class="k">Mapped coverage</div><div class="v">${cov != null ? esc(cov) + "%" : "—"}</div></div>
        <div><div class="k">Findings</div><div class="v">${esc(nf)}</div></div>
        <div><div class="k">Mapped rooms</div><div class="v">${Array.isArray(w.rooms) ? w.rooms.length : "—"}</div></div></div>
      ${Array.isArray(w.rooms) && w.rooms.length ? `<span class="muted small">${esc(w.rooms.join(" · "))}</span>` : ""}
    </div></a>`;
}

function renderWalkCards() {
  if (!walkItems) {
    $("walks").innerHTML = $("dash-walks").innerHTML = `<div class="card empty-state">Loading walkthroughs…</div>`;
    return;
  }
  const sample = walkItems.find(w => w.name === "grade_B" && w.url);
  $("sample-feature").hidden = !sample;
  if (sample) {
    $("sample-grade").textContent = sample.grade ? "· Grade " + sample.grade : "";
    $("sample-link").href = sample.url;
  }
  const done = walkItems.filter((w) => w.url).length;
  $("nav-walk-count").textContent = done || "";
  const html = walkItems.map(walkCardHtml).join("");
  $("walks").innerHTML = html || `<div class="card empty-state">No walkthroughs yet — upload a video to build the first 3D inspection.</div>`;
  $("dash-walks").innerHTML = walkItems.filter((w) => w.url).slice(0, 6).map(walkCardHtml).join("")
    || `<div class="card empty-state">No walkthroughs yet. <a href="#/walkthroughs">Upload a video</a>.</div>`;
  document.querySelectorAll("[data-walk]").forEach((b) => b.onclick = () => { watchWalk(b.dataset.walk); go("#/walkthroughs"); });
  bindDeletes($("walks")); bindDeletes($("dash-walks"));
}

function pickWalk() {
  const f = $("walk-file").files[0];
  $("walk-go").disabled = !f || !!watching;
  $("walk-drop-text").textContent = f ? f.name : "Drop a video here or browse";
  $("walk-drop").classList.toggle("has-file", !!f);
  const preview = $("walk-preview");
  if (preview.src) URL.revokeObjectURL(preview.src);
  preview.removeAttribute("src"); preview.hidden = !f;
  if (f) preview.src = URL.createObjectURL(f);
}

function setWalkStep(step) {
  const idx = WALK_STEPS.indexOf(step);
  document.querySelectorAll("#walk-steps li").forEach((li, i) => {
    li.classList.toggle("done", i < idx); li.classList.toggle("active", i === idx);
  });
  const li = $("walk-steps").querySelector(`[data-step="${step}"] .st`);
  setStageText("walk", li ? li.firstChild.textContent : step);
}

// Infer the current step from the log of scripts/inspect_walkthrough.py.
function walkStepFromLog(lines) {
  const txt = lines.join("\n");
  if (/rendering live map|building 3D GLBs|findings placed in 3D/.test(txt)) return "render";
  if (/AI keyframes|INS-\d+/.test(txt)) return "ai";
  if (/coverage over|SLAM run:|converting SLAM videos/.test(txt)) return "coverage";
  return "slam";
}

const cleanLine = (l) => l.replace(/\u001b\[[0-9;]*m/g, "").trim();

function startWalkPanel(name, videoUrl) {
  runState.walk = { t0: Date.now(), name, videoUrl: videoUrl || null, log: "starting…", prog: null, stageText: "" };
  $("walk-go").disabled = true; $("walk-go").classList.add("busy");
  if (panelOwner === "walk") paintOwner("walk");
  placeRunning();
  startClock();
}

function stopWalkPanel() {
  watching = null; stopClockIfIdle();
  $("walk-go").disabled = !$("walk-file").files.length; $("walk-go").classList.remove("busy");
  runState.walk.prog = null;
  if (panelOwner === "walk") $("run-vid").pause();
  placeRunning();
}

function watchWalk(name, videoUrl) {
  if (watching === name) return;
  watching = name;
  startWalkPanel(name, videoUrl);
  setWalkStep("slam");
  const view = `/walkthroughs/${name}/`;
  let misses = 0, fails = 0;
  const tick = async () => {
    if (watching !== name) return;
    let l;
    try {
      const r = await api(`/walkthrough/${name}/log`);
      if (r.status === 404) {                       // log file not created yet: job is still starting
        if (++misses < 60) { setTimeout(tick, 3000); return; }
        throw new Error("no progress log");
      }
      if (!r.ok) throw new Error(r.statusText);
      l = await r.json();
      fails = 0;
    } catch (err) {                     // transient blip: retry; server gone: stop the animation
      if (++fails < 4) { setTimeout(tick, 4000); return; }
      stopWalkPanel(); $("walk-status").textContent = LOST; return;
    }
    const lines = (l.tail || []).map(cleanLine);
    $("walk-status").innerHTML = `<span class="mini-spin"></span>${esc(name)}: ${esc(l.status)}`;
    if (["queued", "uploading", "running"].includes(l.status)) {
      setWalkStep(l.status === "running" ? walkStepFromLog(lines) : "upload");
      const p = l.progress;
      if (p) {
        runState.walk.t0 = Date.now() - p.elapsed_s * 1000;   // server clock: survives page reloads

      }
      setTimeout(tick, 4000); return;
    }
    stopWalkPanel(); walks();
    if (l.status === "done") {
      $("walk-status").innerHTML = `${esc(name)}: done — <a href="${esc(view)}" target="_blank" rel="noopener">` +
        `<strong>Open results (3D model, live map, risk report) ↗</strong></a>`;
      if (currentView === "walkthroughs") {
        $("walk-status").innerHTML += " — opening…";
        setTimeout(() => { location.href = view; }, 1500);   // a popup would be blocked after the long wait
      } else toast(`Walkthrough <b>${esc(name)}</b> is ready — <a href="${esc(view)}">open 3D results</a>`, 20000);
    } else {
      $("walk-status").textContent = l.status === "unknown"
        ? `${name}: stopped before finishing (the server was restarted). Upload the video again — finished 3D steps are reused.`
        : `The walkthrough could not be completed. Check the video and try again.`;
    }
  };
  tick();
}

async function submitWalk(e) {
  e.preventDefault();
  const f = $("walk-file").files[0]; if (!f) return;
  const fd = new FormData(); fd.append("video", f);
  const prop = $("walk-property").value.trim() || $("property").value.trim();
  if (prop) fd.append("property_id", prop);
  const mode = (document.querySelector('input[name="walk-mode"]:checked') || {}).value || "advanced";
  fd.append("mode", mode);
  const poses = $("walk-poses") && $("walk-poses").files[0];
  if (poses) fd.append("phone_poses", poses);
  const videoUrl = URL.createObjectURL(f);
  const base = (f.name.replace(/\.[^.]*$/, "").replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 55)) || "walkthrough";
  const name = mode === "lite" || mode === "check" ? `${base}_${mode}` : base;   // same naming as the server
  watching = null;
  startWalkPanel(name, videoUrl);
  watching = "upload:" + name; placeRunning();
  setWalkStep("upload");
  $("walk-status").innerHTML = `<span class="mini-spin"></span>Uploading…`;
  try {
    const r = await api("/walkthrough", { method: "POST", body: fd });
    let j = null; try { j = await r.json(); } catch { /* non-JSON body */ }
    watching = null;
    if (r.status === 409) { watchWalk(name, videoUrl); return; }   // already running: just show its progress
    if (!r.ok) throw new Error(errText(r, j));
    watchWalk(j.name, videoUrl);
  } catch (err) { stopWalkPanel(); $("walk-status").textContent = "Failed: " + err.message; }
}

function showError(msg) { const e = $("error"); e.textContent = msg; e.hidden = false; }
function hideError() { $("error").hidden = true; }
init();
