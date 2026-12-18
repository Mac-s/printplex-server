// PrintPlex Server — dashboard vanilla JS (pas de build step).
// Mirrors the macOS app's ContentView/ProjectCardView/SettingsView: sidebar
// filters (bibliothèque, Shopify, types 3D, catégories, tags, matériaux,
// créateurs), grille de projets avec visuels, panneau de détail, réglages.
"use strict";

// ───────────────────────── State ─────────────────────────

const state = {
  projects: [],           // [ProjectDTO] from /api/projects (list — no `files`)
  unsorted: [],           // [FileDTO] from /api/files/unsorted
  fileStats: null,        // {stl,threeMF,obj,step,other,unsorted} from /api/files/stats
  fileListCache: {},      // kind -> [FileDTO], lazily fetched for the "Types 3D" flat view
  shopifyProducts: [],    // [ShopifyProduct], only populated once a sync has happened
  shopifyConfigured: false,
  shopifyStoreDomain: "",
  printers: [],
  materials: [],
  view: "grid",           // "grid" | "project" | "settings"
  // {type:"all"|"todo"} — full-page views, unrelated to the combinable filters below.
  // {type:"kind", value} | {type:"shopifyOrphans"} — exclusive special views (flat file
  // list / products list, not a project grid), also unrelated to the combinable filters.
  // {type:"filtered"} — project grid narrowed by whichever `selected` sets below are
  // non-empty, ANDed together across fields (e.g. creator=ForgeCore AND printed=true).
  filter: { type: "all" },
  selected: {
    category: new Set(), tag: new Set(), character: new Set(), material: new Set(), creator: new Set(),
    printed: new Set(), shopify: new Set(), estimated: new Set(),
  },
  // "Categories"/"Materiaux"/"Tags"/"Types 3D" tend to accumulate a lot of
  // entries — collapsed by default so the sidebar opens uncluttered; "creator"
  // and "printed" stay expanded since they're short.
  collapsedGroups: new Set(["types", "category", "material", "tag"]),
  searchText: "",
  selectMode: false,      // grid "Sélectionner" mode (batch tag/character edits)
  batch: new Set(),       // project ids ticked in select mode
  selectedId: null,       // open project id (view === "project")
  settingsTab: "library",
};

const FILTER_FIELDS = {
  category: { label: "Categories", icon: "📁", multivalued: false, rename: true,  getValues: (p) => (p.category ? [p.category] : []) },
  tag:      { label: "Tags",       icon: "🏷️", multivalued: true,  rename: false, getValues: (p) => p.tags || [] },
  character: { label: "Personnages", icon: "🎭", multivalued: true, rename: false, getValues: (p) => p.characters || [] },
  material: { label: "Materiaux",  icon: "🧵", multivalued: true,  rename: true,  getValues: (p) => p.suggestedMaterials || [] },
  creator:  { label: "Createurs",  icon: "👤", multivalued: false, rename: true,  getValues: (p) => (p.creator ? [p.creator] : []) },
  // Impression / Shopify have their own bespoke sidebar blocks (icons + French
  // labels per value, e.g. "Déjà imprimé") rather than the generic value-list
  // renderer below — `custom: true` keeps them out of that generic loop while
  // still letting them combine with the other fields via `state.selected`.
  printed:  { label: "Impression", custom: true, multivalued: false, getValues: (p) => [p.alreadyPrinted ? "printed" : "not-printed"] },
  shopify:  { label: "Shopify",    custom: true, multivalued: false, getValues: (p) => [shopifyStatusOf(p)] },
  // Rendered in the same "Impression" sidebar section as `printed` (see
  // renderSidebar) but kept as its own field/key so the two combine with AND
  // semantics instead of one overwriting the other (e.g. déjà imprimé AND
  // pas encore estimé).
  estimated: { label: "Impression", custom: true, multivalued: false, getValues: (p) => [p.hasManualEstimate ? "estimated" : "not-estimated"] },
};
const FILTER_VALUE_LABELS = {
  printed: { printed: "Déjà imprimé", "not-printed": "Non imprimé" },
  estimated: { estimated: "Estimé manuellement", "not-estimated": "À estimer" },
};
// `shopify`'s labels come from SHOPIFY_STATUS_LABEL, declared further below —
// looked up lazily here (at call time) rather than folded into
// FILTER_VALUE_LABELS above, since that object literal evaluates immediately
// and SHOPIFY_STATUS_LABEL wouldn't exist yet at that point in the script.
function filterValueLabel(key, value) {
  if (key === "shopify") return SHOPIFY_STATUS_LABEL[value] || value;
  return FILTER_VALUE_LABELS[key]?.[value] || value;
}

const FILE_KIND_LABELS = { stl: "STL", threeMF: "3MF", obj: "OBJ", step: "STEP" };
const FILE_KIND_ICON = { stl: "🧊", threeMF: "🧊", obj: "🔄", step: "📐" };
const FILE_ROLE_ICON = {
  modelPart: "🧊", renderImage: "🖼️", video: "🎬", document: "📄", slicerConfig: "⚙️", other: "📦",
};
const SHOPIFY_STATUS_LABEL = { active: "En vente", draft: "Brouillon", archived: "Archivé", none: "Non synchronisé" };

// Flat checkmark-circle icon (SF Symbols' checkmark.circle.fill/circle glyphs
// aren't embeddable outside Apple platforms — this is a vector approximation
// in the same minimal style, System Green when checked).
const PRINTED_CHECK_SVG = `<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><circle cx="12" cy="12" r="10" fill="#34c759"/><path d="M7 12.5l3.2 3.2L17 8.8" fill="none" stroke="#fff" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const PRINTED_CIRCLE_SVG = `<svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true"><circle cx="12" cy="12" r="9.3" fill="none" stroke="#fff" stroke-width="1.6" opacity="0.9"/></svg>`;

// ───────────────────────── Formatting helpers ─────────────────────────

function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// Allowlist sanitizer for the rich description/notes editor (Lot 5) — kept
// deliberately small (7 tags) rather than pulling in a full HTML-parsing
// dependency. This is the client-side half (on paste + before every save);
// the server re-sanitizes independently since this field ends up on Shopify
// and the client can't be trusted to enforce it.
const RICH_HTML_ALLOWED_TAGS = new Set(["P", "STRONG", "EM", "BR", "UL", "LI", "A"]);
const RICH_HTML_TAG_RENAME = { B: "STRONG", I: "EM" };
function sanitizeRichHtml(html) {
  const template = document.createElement("template");
  template.innerHTML = html || "";
  template.content.querySelectorAll("script, style").forEach((el) => el.remove()); // drop tag + content, not just the tag
  // A manual pointer-walk rather than `for (const c of Array.from(...))`:
  // unwrapping a disallowed tag (e.g. a pasted <div> or <script>) moves its
  // children up to become new siblings, and a pre-snapshotted child list
  // would skip straight past them unvisited — which let a <script>/<img
  // onerror> nested inside a stripped wrapper survive sanitization entirely.
  const walk = (parent) => {
    let child = parent.firstChild;
    while (child) {
      const next = child.nextSibling;
      if (child.nodeType === Node.TEXT_NODE) { child = next; continue; }
      if (child.nodeType !== Node.ELEMENT_NODE) { parent.removeChild(child); child = next; continue; }

      const renamed = RICH_HTML_TAG_RENAME[child.tagName];
      if (renamed) {
        const replacement = document.createElement(renamed.toLowerCase());
        while (child.firstChild) replacement.appendChild(child.firstChild);
        parent.replaceChild(replacement, child);
        walk(replacement);
        child = next;
        continue;
      }
      if (!RICH_HTML_ALLOWED_TAGS.has(child.tagName)) {
        let firstUnwrapped = null;
        while (child.firstChild) {
          const c = child.firstChild;
          parent.insertBefore(c, child);
          if (!firstUnwrapped) firstUnwrapped = c;
        }
        parent.removeChild(child);
        child = firstUnwrapped || next; // re-scan the freed children too
        continue;
      }
      if (child.tagName === "A") {
        const href = child.getAttribute("href") || "";
        const isSafe = /^https?:/i.test(href) || href.startsWith("mailto:");
        for (const attr of Array.from(child.attributes)) {
          if (!["href", "title", "target"].includes(attr.name)) child.removeAttribute(attr.name);
        }
        if (isSafe) child.setAttribute("rel", "noopener noreferrer");
        else child.removeAttribute("href");
      } else {
        for (const attr of Array.from(child.attributes)) child.removeAttribute(attr.name);
      }
      walk(child);
      child = next;
    }
  };
  walk(template.content);
  return template.innerHTML;
}

function formatBytes(n) {
  if (!n) return "0 o";
  const units = ["o", "Ko", "Mo", "Go"];
  let i = 0, v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function formatDate(iso) {
  if (!iso) return "jamais";
  const d = new Date(iso);
  return d.toLocaleString("fr-FR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
}

const relativeTimeFormatter = new Intl.RelativeTimeFormat("fr", { numeric: "auto" });
const RELATIVE_UNITS = [
  ["year", 31536000], ["month", 2592000], ["week", 604800],
  ["day", 86400], ["hour", 3600], ["minute", 60],
];
function formatRelative(iso) {
  if (!iso) return "";
  const diffSec = Math.round((new Date(iso) - new Date()) / 1000);
  const abs = Math.abs(diffSec);
  for (const [unit, secs] of RELATIVE_UNITS) {
    if (abs >= secs) return relativeTimeFormatter.format(Math.round(diffSec / secs), unit);
  }
  return relativeTimeFormatter.format(diffSec, "second");
}

// PrintEstimate's formatted*/totalCostEur members are Swift *computed*
// properties — Codable synthesis only encodes stored ones, so the JSON
// response never has them. Recompute the same formatting here from the raw
// numeric fields (mirrors PrintEstimate's computed properties in PrintEstimator.swift).
function formatDuration(totalSeconds) {
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  if (h > 0) return m > 0 ? `${h}h ${m}min` : `${h}h`;
  return `${Math.max(1, m)}min`;
}
function formatEur(n) { return `${n.toFixed(2)} €`; }

let lastLocalWrite = 0;
async function api(path, options = {}) {
  if (options.method && options.method !== "GET") lastLocalWrite = Date.now();
  const res = await fetch(path, {
    headers: options.body ? { "Content-Type": "application/json" } : {},
    ...options,
  });
  if (!res.ok) {
    let reason = res.statusText;
    try { reason = (await res.json()).reason ?? reason; } catch (_) {}
    // A stale/expired session (server restarted — sessions are in-memory —
    // or logged out elsewhere) shows up as a 401 on some *other* call, not
    // on /api/auth/* itself. Re-prompt for login rather than leaving the
    // dashboard silently broken.
    if (res.status === 401 && !path.startsWith("/api/auth/")) {
      handleSessionExpired();
    }
    const err = new Error(reason);
    err.status = res.status;
    throw err;
  }
  const ct = res.headers.get("content-type") || "";
  return ct.includes("application/json") ? res.json() : null;
}

// ───────────────────────── Status bar ─────────────────────────

async function refreshStatus() {
  const status = await api("/api/scan/status");
  document.getElementById("statProjects").textContent = status.projectCount;
  document.getElementById("statFiles").textContent = status.fileCount;
  document.getElementById("statScan").textContent = formatDate(status.lastScanDate);

  const pill = document.getElementById("scanPill");
  const btn = document.getElementById("btnScan");
  if (status.isScanning) {
    pill.textContent = "scan en cours…";
    pill.className = "pill scanning";
    btn.disabled = true;
  } else {
    pill.textContent = "inactif";
    pill.className = "pill";
    btn.disabled = false;
  }
  return status;
}

async function triggerScan() {
  document.getElementById("btnScan").disabled = true;
  document.getElementById("scanPill").textContent = "démarrage…";
  document.getElementById("scanPill").className = "pill scanning";
  try {
    await api("/api/scan", { method: "POST" });
  } catch (e) {
    logLine(`Erreur au déclenchement : ${e.message}`, "error");
  }
}

// ───────────────────────── Scan log (SSE) ─────────────────────────

function logLine(text, kind = "") {
  const log = document.getElementById("scanLog");
  if (log.querySelector(".empty")) log.innerHTML = "";
  const line = document.createElement("div");
  line.className = `log-line ${kind}`;
  const time = new Date().toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  line.textContent = `${time}  ${text}`;
  log.appendChild(line);
  log.scrollTop = log.scrollHeight;
  while (log.children.length > 200) log.removeChild(log.firstChild);
}

function connectScanEvents() {
  const source = new EventSource("/api/scan/events");
  source.onmessage = (evt) => {
    let data;
    try { data = JSON.parse(evt.data); } catch (_) { return; }
    switch (data.type) {
      case "scanStarted":
        logLine(data.librariesCount > 0
          ? `Scan démarré (${data.librariesCount} bibliothèque${data.librariesCount === 1 ? "" : "s"})`
          : `Scan démarré — aucune bibliothèque configurée`, "start");
        break;
      case "libraryStarted":
        logLine(`📁 Bibliothèque : ${data.libraryName}`);
        break;
      case "projectDiscovered":
        logLine(`Projet : ${data.projectName}`);
        scheduleScanRefresh(); // new projects show up while the scan runs, not only at the end
        break;
      case "projectComplete":
        logLine(`✓ Projet terminé — ${data.filesFound} fichiers au total`);
        break;
      case "meshParsed":
        logLine(`Maillage analysé : ${data.path.split("/").pop()}`);
        break;
      case "scanCompleted":
        logLine(`Scan terminé — ${data.projectsFound} projets, ${data.filesFound} fichiers`, "done");
        refreshStatus();
        scheduleSoftRefresh();
        break;
      case "libraryChanged":
        scheduleSoftRefresh(data.projectId);
        break;
      case "error":
        logLine(`Erreur : ${data.message}`, "error");
        refreshStatus();
        break;
    }
  };
  // EventSource auto-reconnects by itself; the only thing to do on our side
  // is catch up on whatever was missed while the connection was down.
  let dropped = false;
  source.onerror = () => { dropped = true; };
  source.onopen = () => {
    if (dropped) { dropped = false; scheduleSoftRefresh(); }
  };
}

// ── Live refresh ──
// Server events (SSE, see connectScanEvents) say "something changed"; the
// browser then re-reads the data and redraws what's on screen *without*
// resetting the user's place — unlike onLibraryChanged(), which is the
// heavier "re-render everything" used after explicit settings changes.

let softRefreshTimer = null;
let softRefreshRunning = false;
let softRefreshAgain = false;
let scanRefreshTimer = null;

// Projects named by "libraryChanged" events since the last refresh; an event
// that names none (a scan, a reconnect…) means "re-read everything".
const pendingChangedIds = new Set();
let pendingFullReload = false;

function scheduleSoftRefresh(changedProjectId) {
  if (changedProjectId) pendingChangedIds.add(changedProjectId.toLowerCase());
  else pendingFullReload = true;
  clearTimeout(softRefreshTimer);
  softRefreshTimer = setTimeout(softRefresh, 400);
}

// During a scan, throttle to one refresh every few seconds rather than one
// per discovered project.
function scheduleScanRefresh() {
  if (scanRefreshTimer) return;
  scanRefreshTimer = setTimeout(() => { scanRefreshTimer = null; scheduleSoftRefresh(); }, 4000);
}

/// Re-reads just the projects an event named (one small request each) and
/// swaps them into `state.projects`, instead of re-downloading the whole list.
/// Falls back to the full reload if any of them can't be fetched (deleted…).
async function refreshChangedProjects(ids) {
  try {
    const fresh = await Promise.all(ids.map((id) => api(`/api/projects/${id}`)));
    for (const project of fresh) {
      delete project.files; // list entries never carry files
      const index = state.projects.findIndex((p) => p.id.toLowerCase() === project.id.toLowerCase());
      if (index >= 0) state.projects[index] = project;
      else state.projects.unshift(project);
    }
    state.fileListCache = {};
  } catch (_) {
    await loadLibrary({ shopify: false });
  }
}

function isUserEditing() {
  const el = document.activeElement;
  return !!el && document.getElementById("detail")?.contains(el)
    && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
}

async function softRefresh() {
  if (softRefreshRunning) { softRefreshAgain = true; return; }
  softRefreshRunning = true;
  try {
    const changedIds = [...pendingChangedIds];
    // Many changed projects (e.g. a batch edit) is cheaper as one list call.
    const fullReload = pendingFullReload || changedIds.length === 0 || changedIds.length > 8;
    pendingChangedIds.clear();
    pendingFullReload = false;

    const pendingBefore = state.projects.filter((p) => p.sourceScrapeStatus === "pending");
    if (fullReload) await loadLibrary({ shopify: false });
    else await refreshChangedProjects(changedIds);
    for (const before of pendingBefore) {
      const now = state.projects.find((p) => p.id === before.id);
      if (!now || now.sourceScrapeStatus === "pending") continue;
      if (now.sourceScrapeStatus === "failed") {
        showToast(`Scraping échoué — ${now.name} : ${now.sourceScrapeError || "erreur inconnue"}`, { kind: "err", href: `#/project/${now.id}`, ms: 12000 });
      } else {
        showToast(`Scraping terminé — ${now.name}`, { kind: "ok", href: `#/project/${now.id}` });
      }
    }
    state.fileListCache = {};
    renderSidebar();
    if (state.view === "grid") {
      const y = window.scrollY;
      renderGrid();
      window.scrollTo(0, y);
    } else if (state.view === "project" && state.selectedId
               && (fullReload || changedIds.includes(state.selectedId.toLowerCase()))
               && !isUserEditing() && Date.now() - lastLocalWrite > 2500) {
      await openProject(state.selectedId, { quiet: true });
    }
    // Settings forms are left alone on purpose: redrawing would wipe half-typed input.
  } catch (e) {
    console.error("Rafraîchissement automatique échoué", e);
  } finally {
    softRefreshRunning = false;
    if (softRefreshAgain) { softRefreshAgain = false; scheduleSoftRefresh(); }
  }
}

/// Reloads everything derived from the library and re-renders whatever is
/// currently on screen, without disturbing the user's place (selected
/// filters, open project, settings tab).
async function onLibraryChanged() {
  await loadLibrary();
  state.fileListCache = {};
  renderSidebar();
  if (state.view === "grid") renderGrid();
  else if (state.view === "project" && state.selectedId) openProject(state.selectedId);
  else if (state.view === "settings") openSettings(state.settingsTab);
}

// ───────────────────────── Data loading ─────────────────────────

// `shopify: false` keeps the Shopify product list already in memory instead
// of re-downloading it (it's large, and only changes on an explicit sync).
async function loadLibrary({ shopify = true } = {}) {
  const [projects, unsorted, fileStats, overview] = await Promise.all([
    api("/api/projects"), api("/api/files/unsorted"), api("/api/files/stats"), api("/api/settings"),
  ]);
  state.projects = projects;
  state.unsorted = unsorted;
  state.fileStats = fileStats;
  state.mediaPath = overview.mediaPath;
  state.shopifyConfigured = overview.shopifyConfigured;
  state.shopifyStoreDomain = overview.shopifyStoreDomain;
  // Only fetch the product list once a sync has actually happened — otherwise
  // this GET would trigger a *lazy* first sync just from opening the dashboard.
  if (!shopify && overview.shopifyConfigured && overview.shopifyLastSyncDate) {
    // keep state.shopifyProducts as is
  } else if (overview.shopifyConfigured && overview.shopifyLastSyncDate) {
    try { state.shopifyProducts = await api("/api/shopify/products"); }
    catch (_) { state.shopifyProducts = []; }
  } else {
    state.shopifyProducts = [];
  }
}

async function loadReferenceData() {
  [state.printers, state.materials] = await Promise.all([
    api("/api/printers"),
    api("/api/materials"),
  ]);
}

function selectOptionsHtml(items, selectedId) {
  return items.map((i) => `<option value="${i.id}" ${i.id === selectedId ? "selected" : ""}>${escapeHtml(i.name)}</option>`).join("");
}

// ───────────────────────── Derived data ─────────────────────────

function projectHasCompleteMetadata(p) {
  return Boolean(p.category) && Boolean(p.creator && p.creator.length)
    && (p.suggestedMaterials || []).length > 0 && (p.tags || []).length > 0;
}
// The import block (see `sourceSectionHtml`) shows for every project
// regardless of creator — dispatch to the right scraper happens in
// relay.js, purely by the pasted URL's domain. This only picks a nicer
// icon/label once a URL is known, cosmetic only; an unrecognized domain
// still gets scraped-error feedback from relay.js ("Site non pris en
// charge pour le moment"), not a client-side block here.
function sourcePresetForUrl(url) {
  let hostname;
  try {
    hostname = new URL(url).hostname;
  } catch {
    return null;
  }
  if (hostname.endsWith("prinnit.com")) return { icon: "🔨", label: "ForgeCore" };
  if (hostname.endsWith("makerworld.com")) return { icon: "🧊", label: "MakerWorld" };
  return null;
}

function incompleteProjects() {
  return state.projects.filter((p) => !projectHasCompleteMetadata(p));
}
function missingMetadataLabels(p) {
  const missing = [];
  if (!p.category) missing.push("Catégorie");
  if (!p.creator || !p.creator.length) missing.push("Créateur");
  if (!(p.suggestedMaterials || []).length) missing.push("Matériaux");
  if (!(p.tags || []).length) missing.push("Tags");
  return missing;
}
function recentlyAdded() {
  return [...state.projects]
    .sort((a, b) => new Date(b.dateAdded) - new Date(a.dateAdded))
    .slice(0, 12);
}

function projectsMatchingFilter(key, selectedSet) {
  const cfg = FILTER_FIELDS[key];
  if (selectedSet.size === 0) return state.projects;
  return state.projects.filter((p) => {
    const values = cfg.getValues(p);
    return cfg.multivalued
      ? [...selectedSet].every((v) => values.includes(v))
      : values.some((v) => selectedSet.has(v));
  });
}
// Projects matching every OTHER active field's selection except `excludeKey`
// — the candidate pool a field's own sidebar list/counts are computed
// against, so picking Créateur=ForgeCore actually hides tags/categories that
// no longer occur among ForgeCore projects (faceted-search style narrowing),
// instead of each field only ever narrowing against itself.
function projectsMatchingOtherFilters(excludeKey) {
  let result = state.projects;
  for (const key of Object.keys(FILTER_FIELDS)) {
    if (key === excludeKey) continue;
    const set = state.selected[key];
    if (set.size === 0) continue;
    const matchingIds = new Set(projectsMatchingFilter(key, set).map((p) => p.id));
    result = result.filter((p) => matchingIds.has(p.id));
  }
  return result;
}
function visibleFilterValues(key) {
  const cfg = FILTER_FIELDS[key];
  const candidates = projectsMatchingOtherFilters(key);
  const reachable = new Set(candidates.flatMap(cfg.getValues));
  // Already-selected values stay visible even if the rest of the current
  // selection would otherwise hide them, so there's always a way to see —
  // and deselect — what's currently picked.
  for (const v of state.selected[key]) reachable.add(v);
  return [...reachable].sort((a, b) => a.localeCompare(b));
}
function countForCandidate(key, value) {
  const cfg = FILTER_FIELDS[key];
  const candidates = projectsMatchingOtherFilters(key);
  const candidate = new Set(state.selected[key]);
  candidate.add(value);
  return candidates.filter((p) => {
    const values = cfg.getValues(p);
    return cfg.multivalued
      ? [...candidate].every((v) => values.includes(v))
      : values.some((v) => candidate.has(v));
  }).length;
}

// Below this length, a project name (e.g. "Vase", "Casque") is too generic
// to trust an inclusion match against commercial Shopify titles — it's what
// produced the known false positive (project "Horloge" ↔ product "Grove -
// Horloge de Table Design", which is actually a different ForgeCore project).
const SHOPIFY_NAME_MATCH_MIN_LENGTH = 12;

/// Same lookup as before, plus whether the result came from the (unreliable)
/// name-based fallback rather than an explicit `shopifyProductId` — callers
/// that want to warn the user about a guessed match use this; everything
/// else keeps using the plain `matchShopifyProduct` wrapper below.
function matchShopifyProductInfo(projectName, explicitId) {
  if (explicitId) {
    const idInt = parseInt(explicitId, 10);
    if (!Number.isNaN(idInt)) {
      const explicit = state.shopifyProducts.find((pr) => pr.id === idInt);
      if (explicit) return { product: explicit, guessed: false };
    }
  }
  const name = (projectName || "").trim().toLowerCase();
  if (name.length < SHOPIFY_NAME_MATCH_MIN_LENGTH) return { product: null, guessed: false };
  const candidates = state.shopifyProducts.filter((pr) => {
    const title = pr.title.toLowerCase();
    return title.includes(name) || name.includes(title);
  });
  // Only trust the guess when it's unambiguous — "Brand New Day" matching
  // several products at once is exactly the other failure mode this guards.
  return candidates.length === 1 ? { product: candidates[0], guessed: true } : { product: null, guessed: false };
}
function matchShopifyProduct(projectName, explicitId) {
  return matchShopifyProductInfo(projectName, explicitId).product;
}
function shopifyStatusOf(p) {
  const product = matchShopifyProduct(p.name, p.shopifyProductId);
  return product ? product.status : "none";
}

/// Inverse of the "none" Shopify filter: products that exist on Shopify but
/// that no project in the library currently matches (by explicit assignment
/// or by name), i.e. products still needing a project on this side.
function unmatchedShopifyProducts() {
  const matchedIds = new Set();
  for (const p of state.projects) {
    const product = matchShopifyProduct(p.name, p.shopifyProductId);
    if (product) matchedIds.add(product.id);
  }
  return state.shopifyProducts.filter((pr) => !matchedIds.has(pr.id));
}

function projectMatchesSearch(p, query) {
  if (!query) return true;
  const q = query.toLowerCase();
  return p.name.toLowerCase().includes(q)
    || (p.tags || []).some((t) => t.toLowerCase().includes(q))
    || (p.characters || []).some((c) => c.toLowerCase().includes(q))
    || (p.category || "").toLowerCase().includes(q)
    || (p.creator || "").toLowerCase().includes(q);
}
function applySearch(projects) {
  const q = state.searchText.trim();
  return q ? projects.filter((p) => projectMatchesSearch(p, q)) : projects;
}

// ───────────────────────── Filter state transitions ─────────────────────────

function clearAllMultiSelects() {
  for (const k of Object.keys(FILTER_FIELDS)) state.selected[k].clear();
}

function anySelectionActive() {
  return Object.keys(FILTER_FIELDS).some((k) => state.selected[k].size > 0);
}

// Intersects every non-empty field's matches — e.g. creator={ForgeCore} AND
// printed={printed} narrows down to ForgeCore projects that are also marked
// printed, instead of one field's pick wiping out another's.
function projectsMatchingAllSelected() {
  let result = state.projects;
  for (const key of Object.keys(FILTER_FIELDS)) {
    const set = state.selected[key];
    if (set.size === 0) continue;
    const matchingIds = new Set(projectsMatchingFilter(key, set).map((p) => p.id));
    result = result.filter((p) => matchingIds.has(p.id));
  }
  return result;
}

function activeFilterTitle() {
  const segments = Object.keys(FILTER_FIELDS)
    .map((key) => [...state.selected[key]].map((v) => filterValueLabel(key, v)).sort())
    .filter((values) => values.length > 0)
    .map((values) => values.join("/"));
  return segments.join(" + ") || "Tous les projets";
}

// "all"/"todo"/"kind"/"shopifyOrphans" are exclusive full-page views (a
// different view entirely, not a project grid respecting `selected`) — so
// switching to one of them resets whatever combinable filters were active.
function setSingleFilter(type, value) {
  state.filter = { type, value };
  clearAllMultiSelects();
  goGrid();
}

// Toggles one value within one field's selection, without touching any
// other field's selection — this is what lets creator+printed (etc.) combine
// instead of cancelling each other out.
function toggleMultiFilter(key, value) {
  const set = state.selected[key];
  if (set.has(value)) set.delete(value);
  else set.add(value);
  state.filter = anySelectionActive() ? { type: "filtered" } : { type: "all" };
  goGrid();
}

// `key` may be comma-separated (e.g. "printed,estimated") to clear several
// fields sharing one "Effacer la sélection" link in the same sidebar block.
function clearMultiFilter(key) {
  for (const k of key.split(",")) state.selected[k].clear();
  state.filter = anySelectionActive() ? { type: "filtered" } : { type: "all" };
  goGrid();
}

function clearAllFilters() {
  clearAllMultiSelects();
  state.filter = { type: "all" };
  goGrid();
}

// ───────────────────────── Sidebar ─────────────────────────

function groupHtml(id, title, bodyHtml) {
  const collapsed = state.collapsedGroups.has(id);
  return `
    <div class="filter-group">
      <button class="filter-group-title ${collapsed ? "collapsed" : ""}" data-group="${id}">
        <span class="chevron">▾</span><span>${escapeHtml(title)}</span>
      </button>
      <div class="filter-group-body ${collapsed ? "collapsed" : ""}">${bodyHtml}</div>
    </div>`;
}

function filterItemHtml({ icon, label, count, active, action, value, key }) {
  return `<button class="filter-item ${active ? "active" : ""}" data-action="${action}" ${key != null ? `data-key="${escapeHtml(key)}"` : ""} ${value != null ? `data-value="${escapeHtml(value)}"` : ""}>
    <span class="fi-icon">${icon}</span><span class="fi-label">${escapeHtml(label)}</span><span class="fi-count">${count}</span>
  </button>`;
}

function renderSidebar() {
  const nav = document.getElementById("filterNav");
  const todoCount = state.unsorted.length + incompleteProjects().length;

  let html = "";

  // Bibliothèque (not collapsible, mirrors the macOS sidebar's top section)
  html += `<div class="filter-group">`;
  html += filterItemHtml({ icon: "🗂️", label: "Tous les projets", count: state.projects.length, active: state.filter.type === "all", action: "all" });
  if (todoCount > 0) {
    html += filterItemHtml({ icon: "✅", label: "À faire", count: todoCount, active: state.filter.type === "todo", action: "todo" });
  }
  html += `</div>`;

  // Static — always in the same spot, just disabled with nothing selected —
  // rather than a per-group "Effacer la sélection" link, this resets every
  // combinable field (Impression/Shopify/Categories/Tags/Materiaux/Createurs)
  // in one tap.
  html += `<button class="filter-clear-all" data-action="clearAll" ${anySelectionActive() ? "" : "disabled"}>✕ Effacer tous les filtres</button>`;

  // Impression — déjà imprimé / non imprimé, estimé manuellement / à estimer
  // (two independent fields, combinable with each other and the rest).
  // Counts are narrowed by every OTHER active filter (Créateur, Tags, …) so
  // they stay consistent with what's actually reachable, not just the
  // field's own selection.
  if (state.projects.length > 0) {
    const printedCandidates = projectsMatchingOtherFilters("printed");
    const estimatedCandidates = projectsMatchingOtherFilters("estimated");
    const printedCount = printedCandidates.filter((p) => Boolean(p.alreadyPrinted)).length;
    const notPrintedCount = printedCandidates.filter((p) => !p.alreadyPrinted).length;
    const estimatedCount = estimatedCandidates.filter((p) => Boolean(p.hasManualEstimate)).length;
    const notEstimatedCount = estimatedCandidates.filter((p) => !p.hasManualEstimate).length;
    let body = "";
    body += filterItemHtml({ icon: "✅", label: "Déjà imprimé", count: printedCount, active: state.selected.printed.has("printed"), action: "multi", key: "printed", value: "printed" });
    body += filterItemHtml({ icon: "⭕", label: "Non imprimé", count: notPrintedCount, active: state.selected.printed.has("not-printed"), action: "multi", key: "printed", value: "not-printed" });
    body += filterItemHtml({ icon: "📏", label: "Estimé manuellement", count: estimatedCount, active: state.selected.estimated.has("estimated"), action: "multi", key: "estimated", value: "estimated" });
    body += filterItemHtml({ icon: "❔", label: "À estimer", count: notEstimatedCount, active: state.selected.estimated.has("not-estimated"), action: "multi", key: "estimated", value: "not-estimated" });
    if (state.selected.printed.size > 0 || state.selected.estimated.size > 0) {
      body += `<button class="filter-clear" data-action="clear" data-key="printed,estimated">Effacer la sélection</button>`;
    }
    html += groupHtml("printed", "Impression", body);
  }

  // Shopify status is combinable with the other fields; "produits sans
  // projet" isn't a project attribute at all (it lists orphan Shopify
  // products, not projects) so it stays an exclusive full-page view.
  if (state.shopifyProducts.length > 0) {
    const shopifyCandidates = projectsMatchingOtherFilters("shopify");
    const counts = {
      active: shopifyCandidates.filter((p) => shopifyStatusOf(p) === "active").length,
      draft: shopifyCandidates.filter((p) => shopifyStatusOf(p) === "draft").length,
      archived: shopifyCandidates.filter((p) => shopifyStatusOf(p) === "archived").length,
      none: shopifyCandidates.filter((p) => shopifyStatusOf(p) === "none").length,
    };
    let body = "";
    if (counts.active > 0) body += filterItemHtml({ icon: "✅", label: "En vente", count: counts.active, active: state.selected.shopify.has("active"), action: "multi", key: "shopify", value: "active" });
    if (counts.draft > 0) body += filterItemHtml({ icon: "◌", label: "Brouillon", count: counts.draft, active: state.selected.shopify.has("draft"), action: "multi", key: "shopify", value: "draft" });
    if (counts.archived > 0) body += filterItemHtml({ icon: "📦", label: "Archivé", count: counts.archived, active: state.selected.shopify.has("archived"), action: "multi", key: "shopify", value: "archived" });
    body += filterItemHtml({ icon: "➖", label: "Non synchronisé", count: counts.none, active: state.selected.shopify.has("none"), action: "multi", key: "shopify", value: "none" });
    if (state.selected.shopify.size > 0) {
      body += `<button class="filter-clear" data-action="clear" data-key="shopify">Effacer la sélection</button>`;
    }
    body += filterItemHtml({ icon: "🧩", label: "Produits sans projet", count: unmatchedShopifyProducts().length, active: state.filter.type === "shopifyOrphans", action: "shopifyOrphans" });
    body += filterItemHtml({ icon: "📋", label: "Tâches à faire", count: shopifyTaskEntries().length, active: state.filter.type === "shopifyTasks", action: "shopifyTasks" });
    html += groupHtml("shopify", "Shopify", body);
  }

  // Types 3D
  if (state.fileStats) {
    const body = Object.keys(FILE_KIND_LABELS).map((key) =>
      filterItemHtml({
        icon: FILE_KIND_ICON[key], label: FILE_KIND_LABELS[key],
        count: state.fileStats[key] || 0,
        active: state.filter.type === "kind" && state.filter.value === key,
        action: "kind", value: key,
      })
    ).join("");
    html += groupHtml("types", "Types 3D", body);
  }

  // Categories / Tags / Materiaux / Createurs (printed/shopify have their
  // own bespoke blocks above, rendered from the same FILTER_FIELDS/selected
  // machinery — skipped here via `custom`)
  for (const [key, cfg] of Object.entries(FILTER_FIELDS)) {
    if (cfg.custom) continue;
    const values = visibleFilterValues(key);
    if (values.length === 0) continue;
    let body = values.map((v) => {
      const isSelected = state.selected[key].has(v);
      return `<button class="filter-item ${isSelected ? "active" : ""}" data-action="multi" data-key="${key}" data-value="${escapeHtml(v)}" ${cfg.rename ? 'data-rename="1"' : ""}>
        <span class="fi-icon">${cfg.icon}</span><span class="fi-label">${escapeHtml(v)}</span><span class="fi-count">${countForCandidate(key, v)}</span>
      </button>`;
    }).join("");
    if (state.selected[key].size > 0) {
      body += `<button class="filter-clear" data-action="clear" data-key="${key}">Effacer la sélection</button>`;
    }
    html += groupHtml(key, cfg.label, body);
  }

  nav.innerHTML = html;
}

function toggleGroupCollapse(id) {
  if (state.collapsedGroups.has(id)) state.collapsedGroups.delete(id);
  else state.collapsedGroups.add(id);
  renderSidebar();
}

// ── Mobile sidebar drawer (desktop ignores these — .sidebar/.open only does
// anything under the 860px breakpoint in styles.css) ──
function closeMobileSidebar() {
  document.getElementById("sidebar")?.classList.remove("open");
  document.getElementById("sidebarBackdrop")?.classList.remove("visible");
}
function toggleMobileSidebar() {
  document.getElementById("sidebar")?.classList.toggle("open");
  document.getElementById("sidebarBackdrop")?.classList.toggle("visible");
}

function wireSidebarEvents() {
  const nav = document.getElementById("filterNav");
  nav.addEventListener("click", (evt) => {
    const groupTitle = evt.target.closest(".filter-group-title");
    if (groupTitle) { toggleGroupCollapse(groupTitle.dataset.group); return; }

    const btn = evt.target.closest("[data-action]");
    if (!btn) return;
    switch (btn.dataset.action) {
      case "all": setSingleFilter("all"); break;
      case "todo": setSingleFilter("todo"); break;
      case "kind": setSingleFilter("kind", btn.dataset.value); break;
      case "shopifyOrphans": setSingleFilter("shopifyOrphans"); break;
      case "shopifyTasks": state.filter = { type: "shopifyTasks" }; clearAllMultiSelects(); goGrid(); break;
      case "multi": toggleMultiFilter(btn.dataset.key, btn.dataset.value); break;
      case "clear": clearMultiFilter(btn.dataset.key); break;
      case "clearAll": clearAllFilters(); break;
    }
    // Any of the above navigates somewhere — on the mobile drawer, reveal
    // the result instead of leaving the sidebar covering it.
    closeMobileSidebar();
  });
  nav.addEventListener("contextmenu", (evt) => {
    const btn = evt.target.closest('[data-action="multi"][data-rename="1"]');
    if (!btn) return;
    evt.preventDefault();
    showContextMenu(evt.clientX, evt.clientY, btn.dataset.key, btn.dataset.value);
  });
}

// ── Rename / delete (category, material, creator — mirrors ContentView's contextMenu) ──

function closeContextMenu() {
  document.querySelectorAll(".context-menu").forEach((m) => m.remove());
}

function showContextMenu(x, y, key, value) {
  closeContextMenu();
  const menu = document.createElement("div");
  menu.className = "context-menu";
  menu.style.left = `${x}px`;
  menu.style.top = `${y}px`;
  menu.innerHTML = `
    <button data-act="rename">Renommer…</button>
    <button data-act="delete" class="danger">Supprimer</button>
  `;
  menu.querySelector('[data-act="rename"]').addEventListener("click", () => {
    closeContextMenu();
    const newName = prompt(`Renommer « ${value} » en :`, value);
    if (newName && newName.trim() && newName.trim() !== value) renameFilterValue(key, value, newName.trim());
  });
  menu.querySelector('[data-act="delete"]').addEventListener("click", () => {
    closeContextMenu();
    if (confirm(`Supprimer « ${value} » de tous les projets concernés ?`)) deleteFilterValue(key, value);
  });
  document.body.appendChild(menu);
  setTimeout(() => document.addEventListener("click", closeContextMenu, { once: true }), 0);
}

function patchBodyFor(key, project, { rename, remove }) {
  if (key === "material") {
    const current = project.suggestedMaterials || [];
    const updated = rename
      ? current.map((m) => (m === rename.from ? rename.to : m))
      : current.filter((m) => m !== remove);
    return { suggestedMaterials: updated };
  }
  // category/creator: empty string is the server's "clear this field" convention
  return { [key]: rename ? rename.to : "" };
}

async function renameFilterValue(key, oldValue, newValue) {
  const cfg = FILTER_FIELDS[key];
  const matching = state.projects.filter((p) => cfg.getValues(p).includes(oldValue));
  await Promise.all(matching.map((p) =>
    api(`/api/projects/${p.id}`, { method: "PATCH", body: JSON.stringify(patchBodyFor(key, p, { rename: { from: oldValue, to: newValue } })) })
  ));
  if (state.selected[key].has(oldValue)) {
    state.selected[key].delete(oldValue);
    state.selected[key].add(newValue);
  }
  await onLibraryChanged();
}

async function deleteFilterValue(key, value) {
  const cfg = FILTER_FIELDS[key];
  const matching = state.projects.filter((p) => cfg.getValues(p).includes(value));
  await Promise.all(matching.map((p) =>
    api(`/api/projects/${p.id}`, { method: "PATCH", body: JSON.stringify(patchBodyFor(key, p, { remove: value })) })
  ));
  state.selected[key].delete(value);
  if (!anySelectionActive()) state.filter = { type: "all" };
  await onLibraryChanged();
}

// ───────────────────────── Grid view ─────────────────────────

function setDetailWide(isWide) {
  document.getElementById("detail").classList.toggle("detail-wide", isWide);
}

function showGrid(opts = {}) {
  stopSourceScrapePolling();
  if (!opts.keepFilter) state.filter = { type: "all" };
  state.view = "grid";
  state.selectedId = null;
  setDetailWide(true);
  setSettingsButtonActive(false);
  renderSidebar();
  renderGrid();
}

// ───────────────────────── Routing ─────────────────────────
// Hash-based (#/, #/project/<id>, #/settings/<tab>) so the browser's own
// back/forward buttons and deep links work with no server-side catch-all
// route. User-initiated navigation goes through go*() — which only changes
// the hash — and every route change, including back/forward, funnels
// through applyRoute() → the render functions (showGrid/openProject/...).

const scrollByHash = {};

// Grid hashes carry the active filters and search, e.g.
//   #/?creator=Yosh+Studios&tag=Halloween&q=pikachu   or   #/?view=todo
function isGridHash() {
  const h = location.hash;
  return !h || h === "#" || h === "#/" || h.startsWith("#/?");
}

function gridHashFromState() {
  const params = new URLSearchParams();
  const f = state.filter;
  if (f.type === "todo" || f.type === "shopifyOrphans" || f.type === "shopifyTasks") params.set("view", f.type);
  else if (f.type === "kind") params.set("view", `kind:${f.value}`);
  else for (const key of Object.keys(FILTER_FIELDS)) for (const v of state.selected[key]) params.append(key, v);
  if (state.searchText) params.set("q", state.searchText);
  const qs = params.toString();
  return qs ? `#/?${qs}` : "#/";
}

function loadGridStateFromHash() {
  const params = new URLSearchParams(location.hash.split("?")[1] || "");
  clearAllMultiSelects();
  const view = params.get("view");
  if (view === "todo" || view === "shopifyOrphans" || view === "shopifyTasks") {
    state.filter = { type: view };
  } else if (view?.startsWith("kind:")) {
    state.filter = { type: "kind", value: view.slice(5) };
  } else {
    for (const key of Object.keys(FILTER_FIELDS)) for (const v of params.getAll(key)) state.selected[key].add(v);
    state.filter = anySelectionActive() ? { type: "filtered" } : { type: "all" };
  }
  state.searchText = params.get("q") || "";
  document.getElementById("searchInput").value = state.searchText;
}

function goProject(id) { location.hash = `#/project/${id}`; }
function goSettings(tab) { location.hash = tab ? `#/settings/${tab}` : "#/settings"; }
// State is already updated by the caller (a filter was toggled…); this just
// makes the URL say the same thing — which creates the history entry — and
// the hashchange handler then renders it.
function goGrid() {
  const target = gridHashFromState();
  const current = location.hash || "#/";
  if (current === target) renderGridRoute();
  else location.hash = target;
}

function renderGridRoute() {
  if (state.filter.type === "shopifyTasks") openShopifyTasksView();
  else showGrid({ keepFilter: true });
}

let lastRenderedHash = null;
async function applyRoute() {
  if (lastRenderedHash !== null) scrollByHash[lastRenderedHash] = window.scrollY;
  const hash = location.hash || "#/";
  lastRenderedHash = hash;
  closeMobileSidebar();

  const project = hash.match(/^#\/project\/([^/]+)/);
  const settings = hash.match(/^#\/settings(?:\/([^/]+))?/);
  if (project) {
    exitSelectMode();
    await openProject(decodeURIComponent(project[1]));
    window.scrollTo(0, 0);
  } else if (settings) {
    exitSelectMode();
    await openSettings(settings[1] && SETTINGS_TABS.some((t) => t.id === settings[1]) ? settings[1] : undefined);
    window.scrollTo(0, 0);
  } else {
    loadGridStateFromHash();
    renderGridRoute();
    window.scrollTo(0, scrollByHash[hash] ?? 0);
  }
}

function renderGrid() {
  if (!["all", "filtered"].includes(state.filter.type)) state.selectMode = false;
  renderGridBody();
  updateBatchBar();
}

function renderGridBody() {
  const detail = document.getElementById("detail");
  setDetailWide(true);

  if (state.filter.type === "kind") {
    renderKindFileList(detail, state.filter.value);
    return;
  }
  if (state.filter.type === "shopifyOrphans") {
    renderShopifyOrphansList(detail);
    return;
  }
  if (state.filter.type === "shopifyTasks") {
    renderShopifyTasksView(detail);
    return;
  }

  let sectionsHtml = "";
  let title, projectsForGrid;

  switch (state.filter.type) {
    case "all":
      title = "Tous les projets";
      projectsForGrid = state.projects;
      break;
    case "todo":
      renderTodoView(detail);
      return;
    // One or more fields (category/tag/material/creator/printed/shopify)
    // have an active selection — combine them all with AND semantics.
    case "filtered":
      title = activeFilterTitle();
      projectsForGrid = projectsMatchingAllSelected();
      break;
    default:
      title = "Tous les projets";
      projectsForGrid = state.projects;
  }

  const results = applySearch(projectsForGrid);

  if (state.filter.type === "all") {
    if (state.unsorted.length > 0) sectionsHtml += unsortedSectionHtml();
    if (!state.searchText.trim() && recentlyAdded().length > 1) sectionsHtml += recentlyAddedSectionHtml();
  }

  // The big "no library scanned yet" empty state only applies to the truly
  // empty library — a specific filter (category, Shopify status…) with zero
  // matches instead falls through to the grid-section's own "Aucun résultat".
  const isEmptyLibrary = state.filter.type === "all" && state.projects.length === 0 && state.unsorted.length === 0;
  if (isEmptyLibrary) {
    detail.innerHTML = emptyStateHtml();
    wireEmptyState();
    return;
  }

  sectionsHtml += `
    <div class="grid-section">
      <div class="grid-section-header">
        <div class="grid-section-title">${escapeHtml(title)}</div>
        <div class="grid-section-count">${results.length}</div>
        <button class="btn btn-sm" id="btnSelectMode" style="margin-left:auto">${state.selectMode ? "✕ Terminer" : "☑️ Sélectionner"}</button>
      </div>
      ${results.length === 0
        ? `<div class="empty">Aucun résultat</div>`
        : `<div class="project-grid">${results.map((p) => projectCardHtml(p)).join("")}</div>`}
    </div>`;

  detail.innerHTML = sectionsHtml;
  wireGridCardClicks(detail);
  wireHScrollCardClicks(detail);
  document.getElementById("btnSelectMode")?.addEventListener("click", () => {
    if (state.selectMode) exitSelectMode();
    else state.selectMode = true;
    renderGrid();
  });
}

// ── Batch selection (tags / characters on several projects at once) ──

function exitSelectMode() {
  state.selectMode = false;
  state.batch.clear();
  updateBatchBar();
}

function visibleProjectIds() {
  const base = state.filter.type === "filtered" ? projectsMatchingAllSelected() : state.projects;
  return applySearch(base).map((p) => p.id);
}

function toggleBatch(id) {
  if (state.batch.has(id)) state.batch.delete(id);
  else state.batch.add(id);
  const on = state.batch.has(id);
  document.querySelectorAll(`.project-card[data-open="${id}"]`).forEach((card) => {
    card.classList.toggle("selected", on);
    const check = card.querySelector(".card-check");
    if (check) check.textContent = on ? "✓" : "";
  });
  updateBatchBar();
}

// kind "list": add/remove one value in a multi-valued field; kind "set":
// give every selected project the same single value (empty clears it).
const BATCH_ACTIONS = {
  addTag:          { kind: "list", title: "Ajouter un tag",         field: "addTags",          values: (p) => p.tags || [],          fromSelection: false, placeholder: "Tag…",         label: "＋ 🏷️ Tag" },
  addCharacter:    { kind: "list", title: "Ajouter un personnage",  field: "addCharacters",    values: (p) => p.characters || [],    fromSelection: false, placeholder: "Personnage…",  label: "＋ 🎭 Personnage" },
  removeTag:       { kind: "list", title: "Retirer un tag",         field: "removeTags",       values: (p) => p.tags || [],          fromSelection: true,  placeholder: "Tag…",         label: "− 🏷️ Tag" },
  removeCharacter: { kind: "list", title: "Retirer un personnage",  field: "removeCharacters", values: (p) => p.characters || [],    fromSelection: true,  placeholder: "Personnage…",  label: "− 🎭 Personnage" },
  setCategory:     { kind: "set",  title: "Définir la catégorie",   field: "category",         values: (p) => (p.category ? [p.category] : []), fromSelection: false, placeholder: "Catégorie…", label: "📁 Catégorie" },
  setCreator:      { kind: "set",  title: "Définir le créateur",    field: "creator",          values: (p) => (p.creator ? [p.creator] : []),   fromSelection: false, placeholder: "Créateur…",  label: "👤 Créateur" },
};

function updateBatchBar() {
  let bar = document.getElementById("batchBar");
  if (!(state.view === "grid" && state.selectMode)) { bar?.remove(); return; }
  if (!bar) {
    bar = document.createElement("div");
    bar.id = "batchBar";
    bar.className = "batch-bar";
    bar.addEventListener("click", (evt) => {
      const btn = evt.target.closest("[data-batch]");
      if (!btn || btn.disabled) return;
      const action = btn.dataset.batch;
      if (action === "all") { visibleProjectIds().forEach((id) => state.batch.add(id)); renderGrid(); }
      else if (action === "none") { state.batch.clear(); renderGrid(); }
      else openBatchModal(action);
    });
    document.body.appendChild(bar);
  }
  const n = state.batch.size;
  bar.innerHTML = `
    <span class="batch-count">${n} sélectionné${n > 1 ? "s" : ""}</span>
    <button class="btn btn-sm" data-batch="all">Tout sélectionner (${visibleProjectIds().length})</button>
    <button class="btn btn-sm" data-batch="none" ${n ? "" : "disabled"}>Aucun</button>
    <span class="batch-sep"></span>
    ${Object.entries(BATCH_ACTIONS).map(([key, a]) => `<button class="btn btn-sm btn-primary" data-batch="${key}" ${n ? "" : "disabled"}>${a.label}</button>`).join("")}`;
}

function openBatchModal(actionKey) {
  const action = BATCH_ACTIONS[actionKey];
  const selected = state.projects.filter((p) => state.batch.has(p.id));
  const pool = action.fromSelection ? selected : state.projects;
  const suggestions = [...new Set(pool.flatMap(action.values))].sort((a, b) => a.localeCompare(b, "fr"));

  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal">
      <h2>${action.title}</h2>
      <p class="hint" style="margin:0 0 10px">${selected.length} projet${selected.length > 1 ? "s" : ""} concerné${selected.length > 1 ? "s" : ""}.</p>
      <div class="field">
        <input id="batchValueInput" list="batchValueList" autocomplete="off" placeholder="${action.placeholder}" />
        <datalist id="batchValueList">${suggestions.map((v) => `<option value="${escapeHtml(v)}"></option>`).join("")}</datalist>
      </div>
      <div id="batchModalMessage"></div>
      <div class="modal-actions">
        <button type="button" class="btn btn-sm" id="btnBatchCancel">Annuler</button>
        ${action.kind === "set" ? `<button type="button" class="btn btn-sm" id="btnBatchClear">Effacer la valeur</button>` : ""}
        <button type="button" class="btn btn-primary btn-sm" id="btnBatchConfirm">Appliquer</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  const input = document.getElementById("batchValueInput");
  input.focus();

  const close = () => overlay.remove();
  // `clear` (set-kind only): send "" — which the server reads as "remove this value".
  const confirm = async (clear = false) => {
    const value = clear ? "" : input.value.trim();
    if (!value && !clear) return;
    const msg = document.getElementById("batchModalMessage");
    try {
      const res = await api("/api/projects/batch-update", {
        method: "POST",
        body: JSON.stringify({ ids: [...state.batch], [action.field]: action.kind === "set" ? value : [value] }),
      });
      close();
      await loadLibrary();
      renderSidebar();
      renderGrid();
      showToast(res.updated === 0
        ? "Rien à modifier : tous les projets étaient déjà à jour."
        : `${action.title}${clear ? " (valeur effacée)" : ` « ${value} »`} — ${res.updated} projet${res.updated > 1 ? "s" : ""} modifié${res.updated > 1 ? "s" : ""}.`, { kind: "ok" });
    } catch (e) {
      msg.innerHTML = `<div class="message err">Échec : ${escapeHtml(e.message)}</div>`;
    }
  };
  document.getElementById("btnBatchCancel").addEventListener("click", close);
  document.getElementById("btnBatchConfirm").addEventListener("click", () => confirm());
  document.getElementById("btnBatchClear")?.addEventListener("click", () => confirm(true));
  overlay.addEventListener("click", (evt) => { if (evt.target === overlay) close(); });
  input.addEventListener("keydown", (evt) => {
    if (evt.key === "Enter") confirm();
    if (evt.key === "Escape") close();
  });
}

// ── Toasts ──

function showToast(text, { kind = "info", href = null, ms = 7000 } = {}) {
  let box = document.getElementById("toastBox");
  if (!box) {
    box = document.createElement("div");
    box.id = "toastBox";
    document.body.appendChild(box);
  }
  const toast = document.createElement(href ? "a" : "div");
  toast.className = `toast ${kind}`;
  toast.textContent = text;
  if (href) toast.href = href;
  toast.addEventListener("click", () => toast.remove());
  box.appendChild(toast);
  setTimeout(() => toast.remove(), ms);
}

function renderTodoView(detail) {
  const incomplete = incompleteProjects();
  let html = "";
  if (state.unsorted.length > 0) html += unsortedSectionHtml();
  if (incomplete.length > 0) {
    html += `
      <div class="grid-section">
        <div class="grid-section-header">
          <div class="grid-section-title">⚠️ Métadonnées incomplètes</div>
          <div class="grid-section-count">${incomplete.length}</div>
        </div>
        <div class="project-grid">${incomplete.map((p) => projectCardHtml(p, { missing: true })).join("")}</div>
      </div>`;
  }
  if (html === "") {
    detail.innerHTML = `
      <div class="empty-state">
        <div class="es-icon">✅</div>
        <h2>Tout est à jour</h2>
        <p>Aucun fichier non classé ni projet avec des métadonnées manquantes.</p>
      </div>`;
    return;
  }
  detail.innerHTML = html;
  wireGridCardClicks(detail);
  wireHScrollCardClicks(detail);
}

async function renderKindFileList(detail, kind) {
  detail.innerHTML = `<div class="placeholder">Chargement…</div>`;
  if (!state.fileListCache[kind]) {
    try {
      state.fileListCache[kind] = await api(`/api/files?kind=${encodeURIComponent(kind)}`);
    } catch (e) {
      detail.innerHTML = `<div class="message err">${escapeHtml(e.message)}</div>`;
      return;
    }
  }
  const files = state.fileListCache[kind];
  detail.innerHTML = `
    <div class="grid-section">
      <div class="grid-section-header">
        <div class="grid-section-title">${FILE_KIND_ICON[kind] || ""} ${escapeHtml(FILE_KIND_LABELS[kind] || kind)}</div>
        <div class="grid-section-count">${files.length}</div>
      </div>
      <div class="flat-file-list">
        ${files.length === 0 ? `<div class="empty">Aucun fichier</div>` : files.map((f) => flatFileRowHtml(f)).join("")}
      </div>
    </div>`;
}

function flatFileRowHtml(file) {
  const icon = FILE_ROLE_ICON[file.fileRole] ?? "📦";
  const thumbUrl = file.fileRole === "renderImage" || file.kind === "threeMF" ? `/api/files/${file.id}/thumbnail` : null;
  return `
    <div class="flat-file-row">
      <div class="thumb-box">
        ${thumbUrl ? `<img src="${thumbUrl}" onerror="this.replaceWith(Object.assign(document.createElement('span'),{textContent:'${icon}'}))" />` : icon}
      </div>
      <span class="ff-name">${escapeHtml(file.fileName)}.${escapeHtml(file.fileExtension)}</span>
      <span class="ff-size">${formatBytes(file.fileSize)}</span>
      <a class="btn btn-sm" href="/api/files/${file.id}/download" download>⬇</a>
    </div>`;
}

// ── Shopify products with no matching project (inverse of the "none" filter) ──

function renderShopifyOrphansList(detail) {
  const orphans = unmatchedShopifyProducts();
  detail.innerHTML = `
    <div class="grid-section">
      <div class="grid-section-header">
        <div class="grid-section-title">🧩 Produits Shopify sans projet</div>
        <div class="grid-section-count">${orphans.length}</div>
      </div>
      ${orphans.length === 0
        ? `<div class="empty">Tous les produits synchronisés sont liés à un projet de la bibliothèque.</div>`
        : `<div class="flat-file-list">${orphans.map((p) => shopifyOrphanRowHtml(p)).join("")}</div>`}
    </div>`;
}

function shopifyOrphanRowHtml(product) {
  const price = shopifyLowestPrice(product);
  return `
    <div class="flat-file-row">
      <span class="dot ${product.status === "active" ? "on" : "off"}"></span>
      <span class="ff-name">${escapeHtml(product.title)}</span>
      <span class="ff-size">${escapeHtml(SHOPIFY_STATUS_LABEL[product.status] || product.status)}${price != null ? ` · ${formatEur(price)}` : ""}</span>
      <a class="btn btn-sm" href="https://${escapeHtml(state.shopifyStoreDomain)}/products/${escapeHtml(product.handle)}" target="_blank" rel="noopener">Voir</a>
    </div>`;
}

// ── Shopify tasks dashboard ──
// Purely derived from state.shopifyProducts (already fully loaded client-side
// via /api/shopify/products, bodyHtml/images/variants/metafields included) —
// no dedicated backend endpoint needed.

const SHOPIFY_TASK_DEFS = [
  { key: "description", icon: "📝", label: "Description" },
  { key: "seo", icon: "🔍", label: "SEO" },
  { key: "photos", icon: "📷", label: "Photos" },
  { key: "price", icon: "💰", label: "Prix" },
  { key: "category", icon: "🏷️", label: "Catégorie" },
  { key: "publish", icon: "🚀", label: "Publication" },
];
const SHOPIFY_TASK_LABEL = Object.fromEntries(SHOPIFY_TASK_DEFS.map((d) => [d.key, d]));

function shopifyProductHasSeo(p) {
  return (p.metafields || []).some((m) => m.namespace === "global" && (m.key === "title_tag" || m.key === "description_tag") && (m.value || "").trim());
}
function shopifyProductHasPrice(p) {
  return (p.variants || []).some((v) => parseFloat(v.price || "0") > 0);
}
function shopifyProductHasCategory(p) {
  return Boolean(p.category) || Boolean((p.productType || "").trim());
}
// Missing-task keys for one product, "publish" only surfacing once every
// other task is already done (no point flagging "ready to publish" on a
// product that's still missing its description).
function shopifyProductMissingTasks(p) {
  const ok = {
    description: (p.bodyHtml || "").trim().length > 20,
    seo: shopifyProductHasSeo(p),
    photos: (p.images || []).length > 0,
    price: shopifyProductHasPrice(p),
    category: shopifyProductHasCategory(p),
  };
  const missing = Object.keys(ok).filter((k) => !ok[k]);
  if (missing.length === 0 && p.status !== "active") missing.push("publish");
  return missing;
}

function shopifyTaskEntries() {
  return state.shopifyProducts
    .map((product) => ({ product, missing: shopifyProductMissingTasks(product) }))
    .filter((e) => e.missing.length > 0)
    .sort((a, b) => a.missing.length - b.missing.length || a.product.title.localeCompare(b.product.title, "fr"));
}

function shopifyTaskStatsHtml(entries) {
  const byTask = Object.fromEntries(SHOPIFY_TASK_DEFS.map((d) => [d.key, entries.filter((e) => e.missing.includes(d.key)).length]));
  const readyToPublish = byTask.publish;
  const cards = [
    { value: state.shopifyProducts.length, label: "produits synchronisés" },
    { value: entries.length, label: "à compléter" },
    { value: readyToPublish, label: "prêts à publier", good: true },
    ...SHOPIFY_TASK_DEFS.filter((d) => d.key !== "publish").map((d) => ({ value: byTask[d.key], label: `${d.icon} ${d.label}` })),
  ];
  return `<div class="dash-stats">${cards.map((c) =>
    `<div class="dash-stat${c.good ? " good" : ""}"><div class="dash-stat-value">${c.value}</div><div class="dash-stat-label">${c.label}</div></div>`
  ).join("")}</div>`;
}

function shopifyTaskRowHtml(entry) {
  const p = entry.product;
  const chips = entry.missing.map((k) => `<span class="task-chip">${SHOPIFY_TASK_LABEL[k].icon} ${SHOPIFY_TASK_LABEL[k].label}</span>`).join("");
  return `
    <div class="flat-file-row task-row">
      <span class="dot ${p.status === "active" ? "on" : "off"}"></span>
      <span class="ff-name">${escapeHtml(p.title)}</span>
      <span class="task-chips">${chips}</span>
      <a class="btn btn-sm" href="https://${escapeHtml(state.shopifyStoreDomain)}/admin/products/${p.id}" target="_blank" rel="noopener">Ouvrir</a>
    </div>`;
}

// state.shopifyProducts is fetched once at app startup and the server's own
// Shopify cache only syncs on its very first access (see ShopifyCache.
// productsSyncingIfNeeded) — so without an explicit re-sync here, this view
// would keep showing a product as needing "Publication" long after it was
// actually published (in this app or directly on Shopify).
async function openShopifyTasksView() {
  state.filter = { type: "shopifyTasks" };
  clearAllMultiSelects();
  state.view = "grid";
  state.selectedId = null;
  setDetailWide(true);
  setSettingsButtonActive(false);
  renderSidebar();

  const detail = document.getElementById("detail");
  detail.innerHTML = `<div class="placeholder">Synchronisation avec Shopify…</div>`;
  try {
    await api("/api/shopify/sync", { method: "POST" });
    state.shopifyProducts = await api("/api/shopify/products");
  } catch (_) {
    // Sync failed (offline, bad credentials…) — fall back to whatever was
    // already loaded rather than blocking the view entirely.
  }
  renderSidebar();
  renderShopifyTasksView(detail);
}

function renderShopifyTasksView(detail) {
  const entries = shopifyTaskEntries();
  let html = shopifyTaskStatsHtml(entries);

  if (entries.length === 0) {
    html += `
      <div class="empty-state">
        <div class="es-icon">✅</div>
        <h2>Tout est prêt</h2>
        <p>Tous les produits Shopify synchronisés ont leur description, SEO, photos, prix et catégorie renseignés.</p>
      </div>`;
    detail.innerHTML = html;
    return;
  }

  // Priority: whatever needs the fewest remaining tasks first — the
  // quickest wins, so the list itself doubles as the suggestion.
  const priority = entries.slice(0, 8);
  const rest = entries.slice(8);

  html += `
    <div class="grid-section">
      <div class="grid-section-header">
        <div class="grid-section-title">🎯 Priorité — le moins de travail restant</div>
        <div class="grid-section-count">${priority.length}</div>
      </div>
      <div class="flat-file-list">${priority.map(shopifyTaskRowHtml).join("")}</div>
    </div>`;
  if (rest.length > 0) {
    html += `
      <div class="grid-section">
        <div class="grid-section-header">
          <div class="grid-section-title">Autres produits à compléter</div>
          <div class="grid-section-count">${rest.length}</div>
        </div>
        <div class="flat-file-list">${rest.map(shopifyTaskRowHtml).join("")}</div>
      </div>`;
  }

  detail.innerHTML = html;
}

// ── Unsorted files banner ──

function unsortedSectionHtml() {
  return `
    <div class="grid-section unsorted-banner">
      <div class="grid-section-header">
        <div class="grid-section-title">📥 À trier</div>
        <div class="grid-section-count">${state.unsorted.length} fichier${state.unsorted.length === 1 ? "" : "s"} non classé${state.unsorted.length === 1 ? "" : "s"}</div>
      </div>
      <div class="h-scroll">
        ${state.unsorted.map((f) => miniFileCardHtml(f)).join("")}
      </div>
    </div>`;
}

function miniFileCardHtml(file) {
  const icon = FILE_ROLE_ICON[file.fileRole] ?? "📦";
  const thumbUrl = file.fileRole === "renderImage" || file.kind === "threeMF" ? `/api/files/${file.id}/thumbnail` : null;
  return `
    <div class="mini-card" data-download="${file.id}">
      <div class="thumb-box">
        ${thumbUrl ? `<img src="${thumbUrl}" onerror="this.replaceWith(Object.assign(document.createElement('span'),{textContent:'${icon}'}))" />` : icon}
      </div>
      <div class="fn" title="${escapeHtml(file.fileName)}.${escapeHtml(file.fileExtension)}">${escapeHtml(file.fileName)}</div>
    </div>`;
}

function wireHScrollCardClicks(container) {
  container.querySelectorAll("[data-download]").forEach((el) => {
    el.addEventListener("click", () => {
      window.open(`/api/files/${el.dataset.download}/download`, "_blank");
    });
  });
}

// ── Recently added row ──

function recentlyAddedSectionHtml() {
  const items = recentlyAdded();
  return `
    <div class="grid-section">
      <div class="grid-section-header">
        <div class="grid-section-title">🕐 Ajouté récemment</div>
      </div>
      <div class="h-scroll recent-scroll">
        ${items.map((p) => projectCardHtml(p)).join("")}
      </div>
    </div>`;
}

// ── Project card ──

function projectCardHtml(project, opts = {}) {
  const coverUrl = project.coverFileId ? `/api/files/${project.coverFileId}/thumbnail` : null;
  const product = state.shopifyProducts.length ? matchShopifyProduct(project.name, project.shopifyProductId) : null;
  const tags = project.tags || [];
  const shownTags = tags.slice(0, 6);
  const hiddenCount = tags.length - shownTags.length;

  const selectable = state.selectMode && opts.missing !== true;
  const picked = selectable && state.batch.has(project.id);
  return `
    <div class="project-card${selectable ? " selectable" : ""}${picked ? " selected" : ""}" data-open="${project.id}">
      <div class="cover">
        ${selectable ? `<div class="card-check">${picked ? "✓" : ""}</div>` : ""}
        ${coverUrl
          ? `<img src="${coverUrl}" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'cover-placeholder',textContent:'🧊'}))" />`
          : `<div class="cover-placeholder">🧊</div>`}
        ${product ? `<div class="shopify-badge"><span class="dot ${product.status === "active" ? "on" : "off"}"></span>${escapeHtml(SHOPIFY_STATUS_LABEL[product.status] || product.status)}</div>` : ""}
        ${selectable ? "" : printedBadgeHtml(Boolean(project.alreadyPrinted))}
        ${opts.missing ? `<div class="missing-chips">${missingMetadataLabels(project).map((m) => `<span class="missing-chip">${escapeHtml(m)}</span>`).join("")}</div>` : ""}
      </div>
      <div class="card-body">
        <div class="card-name">${escapeHtml(project.name)}</div>
        ${project.creator ? `<div class="card-creator">${escapeHtml(project.creator)}</div>` : ""}
        <div class="card-counts">
          <span>🧊 ${project.partsCount} pièce${project.partsCount === 1 ? "" : "s"}</span>
          <span>📄 ${project.totalFileCount} fichier${project.totalFileCount === 1 ? "" : "s"}</span>
        </div>
        ${tags.length ? `<div class="card-tags">${shownTags.map((t) => `<span class="tag-chip">${escapeHtml(t)}</span>`).join("")}${hiddenCount > 0 ? `<span class="tag-chip more">+${hiddenCount}</span>` : ""}</div>` : ""}
        <div class="card-footer"><span>${formatRelative(project.lastModifiedAt)}</span></div>
      </div>
    </div>`;
}

/// Always rendered (checked or not) so a batch of already-printed projects
/// can be ticked off straight from the grid, no need to open each one.
function printedBadgeHtml(printed) {
  const title = printed ? "Déjà imprimé — cliquer pour décocher" : "Marquer comme déjà imprimé";
  return `<button type="button" class="printed-badge${printed ? " checked" : ""}" title="${title}">${printed ? PRINTED_CHECK_SVG : PRINTED_CIRCLE_SVG}</button>`;
}

/// Updates every on-screen copy of a project's badge (e.g. it can appear both
/// in "Ajouté récemment" and the main grid at once) without a full re-render.
function syncPrintedBadges(projectId, printed) {
  document.querySelectorAll(`.project-card[data-open="${projectId}"] .printed-badge`).forEach((el) => {
    el.outerHTML = printedBadgeHtml(printed);
  });
}

async function toggleAlreadyPrinted(projectId) {
  const project = state.projects.find((p) => p.id === projectId);
  if (!project) return;
  const next = !project.alreadyPrinted;
  syncPrintedBadges(projectId, next); // optimistic
  try {
    await api(`/api/projects/${projectId}`, { method: "PATCH", body: JSON.stringify({ alreadyPrinted: next }) });
    updateLocalProject(projectId, { alreadyPrinted: next });
    renderSidebar(); // "Impression" group counts
  } catch (e) {
    syncPrintedBadges(projectId, !next); // revert
    alert(`Échec de la mise à jour : ${e.message}`);
  }
}

function wireGridCardClicks(container) {
  container.querySelectorAll("[data-open]").forEach((el) => {
    el.addEventListener("click", (evt) => {
      if (state.selectMode) { toggleBatch(el.dataset.open); return; }
      if (evt.target.closest(".printed-badge")) {
        evt.stopPropagation();
        toggleAlreadyPrinted(el.dataset.open);
        return;
      }
      goProject(el.dataset.open);
    });
  });
}

// ── Empty state ──

function emptyStateHtml() {
  return `
    <div class="empty-state">
      <div class="es-icon">🧊</div>
      <h2>Aucun projet</h2>
      <p>Lancez un scan pour découvrir les projets d'impression 3D de la bibliothèque.</p>
      <button class="btn btn-primary btn-sm" id="btnScanFromEmpty">Lancer un scan</button>
    </div>`;
}
function wireEmptyState() {
  document.getElementById("btnScanFromEmpty")?.addEventListener("click", triggerScan);
}

// ───────────────────────── Project detail ─────────────────────────
// Mirrors ProjectDetailView.swift from the macOS app section-for-section:
// editable header (autosave), image gallery (cover-setting), metadata with
// autocomplete, tags/materials chip editors, notes, actions (web equivalents
// of Finder / slicer launch / SceneKit preview), rich Shopify section,
// per-file print estimation with a persisted manual-work level, and file
// lists grouped by role.

const FILE_ROLE_ORDER = ["modelPart", "slicerConfig", "document", "other"];
const FILE_ROLE_LABELS = {
  modelPart: "Pièces 3D", slicerConfig: "Configuration slicer", document: "Documentation", other: "Autres fichiers",
};
const MANUAL_WORK_LEVELS = ["aucun", "easy", "medium", "hard"];
const MANUAL_WORK_LABEL = { aucun: "Aucun", easy: "Facile", medium: "Moyen", hard: "Difficile" };
const MANUAL_WORK_COST_EUR = { aucun: 0, easy: 5, medium: 10, hard: 25 };
const VIEWABLE_KINDS = new Set(["stl", "threeMF", "obj"]);
const ESTIMATE_PRINTER_KEY = "printplex_estimate_printer_id";
const ESTIMATE_MATERIAL_KEY = "printplex_estimate_material_id";
// Which real path on *this* machine the server's media root is mounted
// under — inherently per-browser, not per-server: the same server viewed
// from a Mac and a PC has a different answer, so this lives in localStorage
// rather than in Réglages (was server-side before, see git history).
const LOCAL_ROOT_PATH_KEY = "printplex_local_root_path";
// Rendered-vs-HTML display preference for the rich editor (Lot 5) — a
// per-browser UI preference, not project data, so localStorage like the key above.
const DESC_EDITOR_MODE_KEY = "printplex_desc_editor_mode";
function getDescEditorMode() {
  return localStorage.getItem(DESC_EDITOR_MODE_KEY) === "html" ? "html" : "rendered";
}
function setDescEditorMode(mode) {
  localStorage.setItem(DESC_EDITOR_MODE_KEY, mode);
}

function localRootPath() {
  return localStorage.getItem(LOCAL_ROOT_PATH_KEY) || "";
}

/// `folderPath` (only ever meaningful inside the container) with the
/// server's media root prefix swapped for this browser's own local root —
/// null whenever that's not set, or `folderPath` doesn't start with the
/// server's media path.
function computeLocalFolderPath(project) {
  const root = localRootPath().trim();
  if (!root || !state.mediaPath || !project.folderPath.startsWith(state.mediaPath)) return null;
  const suffix = project.folderPath.slice(state.mediaPath.length);
  const trimmedRoot = root.endsWith("/") ? root.slice(0, -1) : root;
  return trimmedRoot + suffix;
}

// Per-project-detail-view transient UI state (which file is selected for
// estimation, per-file manual-work picks, per-file plate picks for multi-plate
// 3MF files) — reset every time a project is opened, mirrors the macOS view's @State.
let detailState = { manualWorkPerFile: {}, estimateFileId: "all", platePerFile: {} };

// ── PrintEstimator, ported to JS (mirrors PrintEstimator.swift exactly) so
// changing printer/material/manual-work/file-selection recomputes instantly
// client-side from the already-loaded meshStats, without a round trip. ──

const PRINT_SETTINGS_DEFAULT = { layerHeightMM: 0.2, shellCount: 3, infillPercent: 15, filamentDiameterMM: 1.75 };

function estimatePrint(meshStats, printer, material, manualCostEur, settings = PRINT_SETTINGS_DEFAULT) {
  const lineW = printer.nozzleDiameterMM * 1.2;
  const layerH = settings.layerHeightMM;
  const infill = settings.infillPercent / 100;

  const shellVol = meshStats.surfaceAreaMM2 * lineW * settings.shellCount;
  const coreVol = Math.max(0, meshStats.volumeMM3 - shellVol);
  const plasticMM3 = Math.min(shellVol, meshStats.volumeMM3) + coreVol * infill;

  const crossSection = Math.PI * Math.pow(settings.filamentDiameterMM / 2, 2);
  const baseLengthM = plasticMM3 / crossSection / 1000;
  const baseWeightG = (plasticMM3 / 1000) * material.densityGCM3;

  const layerCount = Math.ceil(Math.max(meshStats.depthMM, 1) / layerH);

  const pathMM = plasticMM3 / (lineW * layerH);
  const nominalSpeed = printer.perimeterSpeedMMPS * 0.30 + printer.infillSpeedMMPS * 0.70;
  const effectiveSpeed = nominalSpeed * printer.speedEfficiency;
  const basePrintSec = pathMM / effectiveSpeed;
  const layerOverheadSec = layerCount * 5.0;

  const overhead = 1.0 + printer.supportsPercent / 100 + printer.purgePercent / 100;
  const lengthM = baseLengthM * overhead;
  const weightG = baseWeightG * overhead;
  const totalSec = Math.ceil((basePrintSec + layerOverheadSec) * overhead + 120);

  const dims = [meshStats.widthMM, meshStats.heightMM, meshStats.depthMM].sort((a, b) => b - a);
  const build = [printer.buildX, printer.buildY, printer.buildZ].sort((a, b) => b - a);
  const fitsOnBed = dims.every((d, i) => d <= build[i]);

  const filamentCostEur = (weightG / 1000) * material.pricePerKg;
  const timeCostEur = (totalSec / 3600) * 2.0;

  return {
    filamentLengthM: lengthM, filamentWeightG: weightG,
    printTimeSeconds: totalSec, layerCount, fitsOnBed,
    printerName: printer.name, materialName: material.name,
    filamentCostEur, timeCostEur, manualCostEur,
  };
}

function totalEstimate(estimates) {
  return {
    filamentLengthM: estimates.reduce((s, e) => s + e.filamentLengthM, 0),
    filamentWeightG: estimates.reduce((s, e) => s + e.filamentWeightG, 0),
    printTimeSeconds: estimates.reduce((s, e) => s + e.printTimeSeconds, 0),
    layerCount: Math.max(...estimates.map((e) => e.layerCount)),
    fitsOnBed: estimates.every((e) => e.fitsOnBed),
    filamentCostEur: estimates.reduce((s, e) => s + e.filamentCostEur, 0),
    timeCostEur: estimates.reduce((s, e) => s + e.timeCostEur, 0),
    manualCostEur: estimates.reduce((s, e) => s + e.manualCostEur, 0),
  };
}

// ── Generic UI helpers: autocomplete popover + small dropdown menu ──

function attachAutocomplete(inputEl, getSuggestions, onSelect) {
  let popover = null;
  function close() { popover?.remove(); popover = null; }
  function open() {
    close();
    const suggestions = getSuggestions(inputEl.value);
    if (!suggestions.length) return;
    popover = document.createElement("div");
    popover.className = "autocomplete-popover";
    const rect = inputEl.getBoundingClientRect();
    popover.style.left = `${rect.left + window.scrollX}px`;
    popover.style.top = `${rect.bottom + window.scrollY + 4}px`;
    popover.style.width = `${Math.max(rect.width, 160)}px`;
    popover.innerHTML = suggestions.map((s) => `<button data-value="${escapeHtml(s)}">${highlightMatch(s, inputEl.value)}</button>`).join("");
    document.body.appendChild(popover);
    popover.querySelectorAll("button").forEach((btn) => {
      // mousedown (not click) fires before the input's blur, so the
      // selection registers before the popover gets torn down by blur.
      btn.addEventListener("mousedown", (evt) => {
        evt.preventDefault();
        onSelect(btn.dataset.value);
        close();
      });
    });
  }
  inputEl.addEventListener("input", open);
  inputEl.addEventListener("focus", open);
  inputEl.addEventListener("blur", () => setTimeout(close, 150));
}

function highlightMatch(text, query) {
  const q = query.trim().toLowerCase();
  if (!q) return escapeHtml(text);
  const idx = text.toLowerCase().indexOf(q);
  if (idx === -1) return escapeHtml(text);
  return `${escapeHtml(text.slice(0, idx))}<b>${escapeHtml(text.slice(idx, idx + q.length))}</b>${escapeHtml(text.slice(idx + q.length))}`;
}

function openDropdownMenu(anchorEl, items) {
  closeContextMenu();
  const rect = anchorEl.getBoundingClientRect();
  const menu = document.createElement("div");
  menu.className = "context-menu";
  menu.style.left = `${rect.left}px`;
  menu.style.top = `${rect.bottom + 4}px`;
  menu.innerHTML = items.map((it, i) => `<button data-i="${i}">${it.label}</button>`).join("");
  document.body.appendChild(menu);
  items.forEach((it, i) => {
    menu.querySelector(`[data-i="${i}"]`).addEventListener("click", () => { closeContextMenu(); it.onClick(); });
  });
  setTimeout(() => document.addEventListener("click", closeContextMenu, { once: true }), 0);
}

function updateLocalProject(id, patch) {
  const idx = state.projects.findIndex((p) => p.id === id);
  if (idx !== -1) Object.assign(state.projects[idx], patch);
}

// Debounced autosave for free-text fields (name/description/creator/category)
// — mirrors the macOS view's scheduleSave()/persistTextFields(): a pause of
// 600ms triggers a save, and losing focus always flushes immediately.
let detailSaveTimer = null;
function scheduleDetailSave(fn) {
  clearTimeout(detailSaveTimer);
  detailSaveTimer = setTimeout(fn, 600);
}
function flushDetailSave(projectId, getPatch) {
  clearTimeout(detailSaveTimer);
  api(`/api/projects/${projectId}`, { method: "PATCH", body: JSON.stringify(getPatch()) })
    .catch((e) => console.error("Échec de l'enregistrement automatique", e));
}

// ── Rich HTML editor (Lot 5) — shared by description and notes ──
// Two modes on one field: a contenteditable "rendered" view with a minimal
// toolbar, and a raw-HTML textarea, toggled via `.rich-editor-toggle` and
// remembered in localStorage. `document.execCommand` is deprecated but still
// the only vanilla-JS way to do rich editing without a CDN dependency.

function richEditorHtml(idPrefix, placeholder) {
  return `
    <div class="rich-editor" id="${idPrefix}Editor">
      <div class="rich-editor-toolbar">
        <button type="button" data-cmd="bold" title="Gras"><b>G</b></button>
        <button type="button" data-cmd="italic" title="Italique"><i>I</i></button>
        <button type="button" data-cmd="insertUnorderedList" title="Liste">☰</button>
        <button type="button" data-cmd="createLink" title="Lien">🔗</button>
        <button type="button" data-cmd="formatBlock" data-value="p" title="Paragraphe">¶</button>
        <span class="rich-editor-spacer"></span>
        <button type="button" class="rich-editor-toggle" title="Basculer rendu / HTML">&lt;/&gt;</button>
      </div>
      <div class="rich-editor-rendered" contenteditable="true" data-placeholder="${escapeHtml(placeholder || "")}"></div>
      <textarea class="rich-editor-html" spellcheck="false" placeholder="${escapeHtml(placeholder || "")}"></textarea>
    </div>`;
}

function wireRichEditor(idPrefix, initialHtml, onSave) {
  const root = document.getElementById(`${idPrefix}Editor`);
  if (!root) return;
  const rendered = root.querySelector(".rich-editor-rendered");
  const htmlArea = root.querySelector(".rich-editor-html");

  rendered.innerHTML = initialHtml || "";
  htmlArea.value = initialHtml || "";

  const applyMode = (mode) => {
    root.classList.toggle("mode-html", mode === "html");
    if (mode === "html") htmlArea.value = rendered.innerHTML;
    else rendered.innerHTML = sanitizeRichHtml(htmlArea.value);
  };
  applyMode(getDescEditorMode());

  const save = () => {
    const html = root.classList.contains("mode-html") ? htmlArea.value : sanitizeRichHtml(rendered.innerHTML);
    onSave(html);
  };

  root.querySelector(".rich-editor-toggle").addEventListener("click", () => {
    save();
    const next = root.classList.contains("mode-html") ? "rendered" : "html";
    setDescEditorMode(next);
    applyMode(next);
  });

  root.querySelectorAll(".rich-editor-toolbar button[data-cmd]").forEach((btn) => {
    btn.addEventListener("mousedown", (e) => e.preventDefault()); // keep selection in the editor
    btn.addEventListener("click", () => {
      rendered.focus();
      const cmd = btn.dataset.cmd;
      if (cmd === "createLink") {
        const url = prompt("URL du lien :", "https://");
        if (!url) return;
        document.execCommand("createLink", false, url);
      } else {
        document.execCommand(cmd, false, btn.dataset.value || null);
      }
      scheduleDetailSave(save);
    });
  });

  rendered.addEventListener("input", () => scheduleDetailSave(save));
  rendered.addEventListener("blur", save);
  rendered.addEventListener("paste", (e) => {
    e.preventDefault();
    const clip = e.clipboardData || window.clipboardData;
    const pasted = clip.getData("text/html") || clip.getData("text/plain").replace(/\n/g, "<br>");
    document.execCommand("insertHTML", false, sanitizeRichHtml(pasted));
  });

  htmlArea.addEventListener("input", () => scheduleDetailSave(save));
  htmlArea.addEventListener("blur", save);
}

function getPersistedEstimatePrinterId() {
  const saved = localStorage.getItem(ESTIMATE_PRINTER_KEY);
  return (saved && state.printers.some((p) => p.id === saved)) ? saved : state.printers[0]?.id;
}
function getPersistedEstimateMaterialId() {
  const saved = localStorage.getItem(ESTIMATE_MATERIAL_KEY);
  return (saved && state.materials.some((m) => m.id === saved)) ? saved : state.materials[0]?.id;
}

async function openProject(id, opts = {}) {
  stopSourceScrapePolling();
  state.selectedId = id;
  state.view = "project";
  setDetailWide(false);
  setSettingsButtonActive(false);
  const detail = document.getElementById("detail");
  const scrollY = window.scrollY;
  if (!opts.quiet) detail.innerHTML = `<div class="placeholder">Chargement…</div>`;
  try {
    const project = await api(`/api/projects/${id}`);
    detailState = { manualWorkPerFile: {}, estimateFileId: "all", platePerFile: {} };
    for (const f of project.files || []) {
      if (f.printParams?.manualWorkLevel) detailState.manualWorkPerFile[f.id] = f.printParams.manualWorkLevel;
    }
    renderProjectDetail(project);
    if (opts.quiet) window.scrollTo(0, scrollY);
  } catch (e) {
    detail.innerHTML = `<div class="message err">Impossible de charger le projet : ${escapeHtml(e.message)}</div>`;
  }
}

function renderProjectDetail(project) {
  const detail = document.getElementById("detail");
  const files = project.files ?? [];
  const modelParts = files.filter((f) => f.fileRole === "modelPart");
  const totalSize = files.reduce((sum, f) => sum + (f.fileSize || 0), 0);

  detail.innerHTML = `
    <div class="detail-header">
      <div class="detail-header-top">
        <input class="detail-name-input" id="detailNameInput" value="${escapeHtml(project.name)}" placeholder="Nom du projet" />
        <span class="cloud-badge">☁️ Local</span>
      </div>
      ${richEditorHtml("detailDesc", "Description…")}
      <div class="detail-stats-row">
        <span>🧊 ${modelParts.length} pièce${modelParts.length === 1 ? "" : "s"}</span>
        <span>📄 ${files.length} fichier${files.length === 1 ? "" : "s"}</span>
        <span>💾 ${formatBytes(totalSize)}</span>
        <span class="muted">${formatRelative(project.lastModifiedAt)}</span>
      </div>
    </div>

    ${imageStripHtml(project)}

    <div class="section">
      <div class="section-title">Métadonnées</div>
      <div class="detail-metadata-row">
        <div class="meta-field"><label>👤 Créateur</label><input id="detailCreatorInput" value="${escapeHtml(project.creator ?? "")}" placeholder="Créateur…" autocomplete="off" /></div>
        <div class="meta-field"><label>📁 Catégorie</label><input id="detailCategoryInput" value="${escapeHtml(project.category ?? "")}" placeholder="Catégorie…" autocomplete="off" /></div>
      </div>
      ${chipEditorHtml("materialsChipList", "Matériaux", "🧵", project.suggestedMaterials || [], "chip-material")}
      ${chipEditorHtml("tagsChipList", "Tags", "🏷️", project.tags || [], "chip-tag")}
      ${chipEditorHtml("charactersChipList", "Personnages", "🎭", project.characters || [], "chip-character")}
      <label class="already-printed-check">
        <input type="checkbox" id="detailAlreadyPrintedCheck" ${project.alreadyPrinted ? "checked" : ""} />
        ✅ Déjà imprimé
      </label>
    </div>

    ${notesSectionHtml(project)}

    ${sourceSectionHtml(project)}

    ${actionsSectionHtml(project, modelParts)}

    ${shopifySectionHtml(project)}

    ${estimateSectionHtml(project)}

    ${fileListSectionsHtml(project)}
  `;

  wireProjectDetailEvents(project);
}

function wireProjectDetailEvents(project) {
  wireHeaderAutosave(project);
  wireMetadataField("detailCreatorInput", "creator", project, () => state.projects.map((p) => p.creator).filter(Boolean));
  wireMetadataField("detailCategoryInput", "category", project, () => state.projects.map((p) => p.category).filter(Boolean));
  wireAlreadyPrintedCheck(project);

  wireChipEditor("materialsChipList", project.suggestedMaterials || [],
    (list) => updateChipField(project, "suggestedMaterials", list),
    (query) => {
      const q = query.trim().toLowerCase();
      if (!q) return [];
      const all = new Set(state.projects.flatMap((p) => p.suggestedMaterials || []));
      return [...all].filter((v) => v.toLowerCase().includes(q) && !(project.suggestedMaterials || []).includes(v)).slice(0, 8);
    });
  wireChipEditor("tagsChipList", project.tags || [],
    (list) => updateChipField(project, "tags", list),
    (query) => {
      const q = query.trim().toLowerCase();
      if (!q) return [];
      const all = new Set(state.projects.flatMap((p) => p.tags || []));
      return [...all].filter((v) => v.toLowerCase().includes(q) && !(project.tags || []).includes(v)).slice(0, 8);
    },
    (value) => {
      const normalized = normalizeForFuzzyMatch(value);
      const allTags = new Set(state.projects.flatMap((p) => p.tags || []));
      for (const existing of allTags) {
        if (existing !== value && normalizeForFuzzyMatch(existing) === normalized) return existing;
      }
      return null;
    });
  wireChipEditor("charactersChipList", project.characters || [],
    (list) => updateChipField(project, "characters", list),
    (query) => {
      const q = query.trim().toLowerCase();
      if (!q) return [];
      const all = new Set(state.projects.flatMap((p) => p.characters || []));
      return [...all].filter((v) => v.toLowerCase().includes(q) && !(project.characters || []).includes(v)).slice(0, 8);
    },
    (value) => {
      const normalized = normalizeForFuzzyMatch(value);
      const allCharacters = new Set(state.projects.flatMap((p) => p.characters || []));
      for (const existing of allCharacters) {
        if (existing !== value && normalizeForFuzzyMatch(existing) === normalized) return existing;
      }
      return null;
    });

  wireSourceSection(project);
  if (project.sourceUrl) {
    wireChipEditor("sourceHardwareChipList", project.sourceHardware || [],
      (list) => updateChipField(project, "sourceHardware", list),
      null);
  }

  wireImageStrip(project);
  wireActionsSection(project, (project.files || []).filter((f) => f.fileRole === "modelPart"));
  wireShopifySection(project);
  wireEstimateSection(project);
  wireFileListEvents();
}

// ── Header (name/description autosave) ──

function wireHeaderAutosave(project) {
  const nameInput = document.getElementById("detailNameInput");

  const saveName = () => {
    const value = nameInput.value.trim();
    if (!value) return; // never autosave an empty project name
    flushDetailSave(project.id, () => ({ name: value }));
  };
  nameInput.addEventListener("input", () => scheduleDetailSave(saveName));
  nameInput.addEventListener("blur", saveName);

  wireRichEditor("detailDesc", project.projectDescription ?? "",
    (html) => flushDetailSave(project.id, () => ({ projectDescription: html })));
  wireRichEditor("detailNotes", project.notes ?? "",
    (html) => flushDetailSave(project.id, () => ({ notes: html })));
}

// ── Metadata (creator/category, with autocomplete drawn from other projects) ──

function wireMetadataField(inputId, fieldKey, project, allValuesFn) {
  const input = document.getElementById(inputId);
  const commitAndSync = (value) => {
    flushDetailSave(project.id, () => ({ [fieldKey]: value }));
    project[fieldKey] = value || null;
    updateLocalProject(project.id, { [fieldKey]: value || null });
    renderSidebar();
  };
  input.addEventListener("input", () => scheduleDetailSave(() => flushDetailSave(project.id, () => ({ [fieldKey]: input.value.trim() }))));
  input.addEventListener("blur", () => commitAndSync(input.value.trim()));
  attachAutocomplete(input, (query) => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return [...new Set(allValuesFn())].filter((v) => v.toLowerCase().includes(q) && v.toLowerCase() !== q).slice(0, 8);
  }, (value) => { input.value = value; commitAndSync(value); });
}

// ── Already-printed checkbox ──

function wireAlreadyPrintedCheck(project) {
  const check = document.getElementById("detailAlreadyPrintedCheck");
  check.addEventListener("change", async () => {
    const value = check.checked;
    try {
      await api(`/api/projects/${project.id}`, { method: "PATCH", body: JSON.stringify({ alreadyPrinted: value }) });
      project.alreadyPrinted = value;
      updateLocalProject(project.id, { alreadyPrinted: value });
    } catch (e) {
      check.checked = !value; // revert the optimistic toggle on failure
      alert(`Échec de la sauvegarde : ${e.message}`);
    }
  });
}

// ── Materials / tags chip editors ──

function chipEditorHtml(containerId, label, icon, items, colorClass) {
  return `
    <div class="chip-editor">
      <label>${icon} ${escapeHtml(label)}</label>
      <div class="chip-list" id="${containerId}">
        ${items.map((v) => `<span class="chip ${colorClass}">${escapeHtml(v)}<button class="chip-remove" data-remove="${escapeHtml(v)}">×</button></span>`).join("")}
        <input class="chip-input" id="${containerId}Input" placeholder="Ajouter…" autocomplete="off" />
      </div>
      <div class="message warn chip-warning" id="${containerId}Warning" hidden></div>
    </div>`;
}

// Accents + naive French plural stripped, so "Echec" and "Échecs" compare
// equal — catches the exact drift the tag lint bilan flagged (Echec vs
// Échecs, singulier vs pluriel) without needing a real stemmer.
function normalizeForFuzzyMatch(value) {
  return value.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/s$/, "");
}

function wireChipEditor(containerId, currentItems, onChange, suggestionsFn, warnFn) {
  const container = document.getElementById(containerId);
  const input = document.getElementById(`${containerId}Input`);
  const warning = document.getElementById(`${containerId}Warning`);

  container.addEventListener("click", (evt) => {
    const btn = evt.target.closest("[data-remove]");
    if (!btn) return;
    onChange(currentItems.filter((v) => v !== btn.dataset.remove));
  });

  function commit() {
    const value = input.value.trim();
    if (!value || currentItems.includes(value)) { input.value = ""; return; }
    if (warning) warning.hidden = true;
    const near = warnFn?.(value);
    if (near && warning) {
      warning.textContent = `⚠️ Ressemble à « ${near} » déjà utilisé — ajouté quand même.`;
      warning.hidden = false;
    }
    onChange([...currentItems, value]);
  }
  input.addEventListener("keydown", (evt) => {
    if (evt.key === "Enter") { evt.preventDefault(); commit(); }
  });
  input.addEventListener("blur", () => { if (input.value.trim()) commit(); });
  if (suggestionsFn) attachAutocomplete(input, suggestionsFn, (value) => { input.value = value; commit(); });
}

async function updateChipField(project, field, newList) {
  project[field] = newList;
  renderProjectDetail(project); // optimistic re-render, mirrors SwiftUI's live binding
  try {
    await api(`/api/projects/${project.id}`, { method: "PATCH", body: JSON.stringify({ [field]: newList }) });
    updateLocalProject(project.id, { [field]: newList });
    renderSidebar();
  } catch (e) {
    alert(`Échec de la sauvegarde : ${e.message}`);
  }
}

// ── Notes ──

function notesSectionHtml(project) {
  return `<div class="section"><div class="section-title">📝 Notes</div>${richEditorHtml("detailNotes", "Notes…")}</div>`;
}

// ── Source (link back to the design's original page + hardware it needs) ──
// Populated either by hand or via an external import (e.g. the ForgeCore
// scraper's import.js) — nothing here is inferred from a scan.

// `source_instruction_images` entries are paths relative to the project
// folder (e.g. "instructions/forgecore-instructions-1.webp" — the ForgeCore
// relay/import.js organizes photos into gallery/users-gallery/instructions
// subfolders), not bare filenames — reconstructed from the file's absolute
// `path` so it can be compared. Falls back to the bare filename for older
// imports that predate the subfolder convention.
function relativeProjectPath(project, file) {
  const prefix = `${project.folderPath}/`;
  return file.path.startsWith(prefix) ? file.path.slice(prefix.length) : `${file.fileName}.${file.fileExtension}`;
}

// Matches `sourceInstructionImages` against the project's already-scanned
// `files` list to get real FileDTOs (with ids) to render thumbnails for.
function sourceInstructionImageFiles(project) {
  const names = new Set(project.sourceInstructionImages || []);
  return (project.files || []).filter((f) => {
    const bare = `${f.fileName}.${f.fileExtension}`;
    return names.has(bare) || names.has(relativeProjectPath(project, f));
  });
}

// Shown under the URL field whenever the relay (npm run relay, on the
// user's own machine — see forgecore-scraper/) is mid-job or last failed.
function sourceScrapeStatusHtml(project) {
  if (project.sourceScrapeStatus === "pending") {
    return `<p class="hint" style="margin:2px 0 12px">⏳ En attente du relais de scraping — lance <code>npm run relay</code> sur ta machine s'il ne tourne pas déjà.</p>`;
  }
  if (project.sourceScrapeStatus === "failed") {
    return `<div class="message err" style="margin:2px 0 12px">Échec du scraping : ${escapeHtml(project.sourceScrapeError || "erreur inconnue")}</div>`;
  }
  return "";
}

function sourceSectionHtml(project) {
  // Shown for every project, regardless of creator — relay.js dispatches to
  // the right scraper purely from the pasted URL's domain (an unrecognized
  // one just reports "Site non pris en charge pour le moment" back through
  // the normal scrape-error path, see relay.js).
  if (!project.sourceUrl) {
    return `
      <div class="section">
        <div class="section-title">🔗 Source</div>
        <div class="field" style="margin-bottom:6px">
          <label>Lien vers la fiche d'origine</label>
          <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap">
            <input id="detailSourceUrlInput" style="flex:1; min-width:200px" placeholder="https://…" autocomplete="off" />
            <button class="btn btn-sm" id="btnSourceScrape" style="white-space:nowrap; flex-shrink:0">🔎 Lancer le scraping</button>
          </div>
        </div>
        ${sourceScrapeStatusHtml(project)}
      </div>`;
  }

  const preset = sourcePresetForUrl(project.sourceUrl) || { icon: "🔗", label: "Source" };
  const instructionFiles = sourceInstructionImageFiles(project);
  return `
    <div class="section">
      <div class="section-title">${preset.icon} ${escapeHtml(preset.label)}</div>
      <div class="field" style="margin-bottom:10px">
        <label>Lien vers la fiche d'origine</label>
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap">
          <input id="detailSourceUrlInput" style="flex:1; min-width:200px" value="${escapeHtml(project.sourceUrl)}" placeholder="https://…" autocomplete="off" />
          <a class="btn btn-sm" href="${escapeHtml(project.sourceUrl)}" target="_blank" rel="noopener">Voir</a>
          <button class="btn btn-sm" id="btnSourceScrape" style="white-space:nowrap; flex-shrink:0">🔁 Relancer le scraping</button>
        </div>
      </div>
      ${sourceScrapeStatusHtml(project)}
      <div class="detail-metadata-row">
        <div class="meta-field"><label>⚖️ Poids estimé (designer)</label><input id="detailSourceWeightInput" value="${escapeHtml(project.sourceEstimatedWeight ?? "")}" placeholder="ex. 1.16kg" autocomplete="off" /></div>
        <div class="meta-field"><label>⏱️ Temps estimé (designer)</label><input id="detailSourcePrintTimeInput" value="${escapeHtml(project.sourceEstimatedPrintTime ?? "")}" placeholder="ex. 2d 5h 44m" autocomplete="off" /></div>
      </div>
      <p class="hint" style="margin:2px 0 12px">Estimation du designer — distincte de l'estimation PrintPlex plus bas, calculée pour ton imprimante/matériau.</p>
      ${chipEditorHtml("sourceHardwareChipList", "Matériel nécessaire", "🔩", project.sourceHardware || [], "chip-material")}
      ${instructionFiles.length ? `
        <div class="chip-editor">
          <label>📋 Instructions de montage</label>
          <div class="image-strip" id="instructionImagesStrip">
            ${instructionFiles.map((f) => `
              <div class="image-strip-item" data-file-id="${f.id}" style="cursor:pointer">
                <img src="/api/files/${f.id}/thumbnail" onerror="this.closest('.image-strip-item').remove()" />
              </div>`).join("")}
          </div>
        </div>` : ""}
    </div>`;
}

// Pasted URL (or "Lancer/Relancer le scraping"): marks the project pending
// (optimistic re-render) and PATCHes the same, for the scraper sidecar
// container (scraper/relay.js) to pick up.
async function launchSourceScrape(project, url) {
  const trimmed = (url || "").trim();
  if (!trimmed) { alert("Colle d'abord le lien vers la fiche d'origine."); return; }
  project.sourceUrl = trimmed;
  project.sourceScrapeStatus = "pending";
  project.sourceScrapeError = null;
  renderProjectDetail(project);
  try {
    await api(`/api/projects/${project.id}`, {
      method: "PATCH",
      body: JSON.stringify({ sourceUrl: trimmed, sourceScrapeStatus: "pending", sourceScrapeError: "" }),
    });
    updateLocalProject(project.id, { sourceUrl: trimmed, sourceScrapeStatus: "pending" });
  } catch (e) {
    project.sourceScrapeStatus = "failed";
    project.sourceScrapeError = e.message;
    renderProjectDetail(project);
  }
}

// While a scrape is pending, poll for the relay's result (base interval —
// this is a background job with no push channel, not a page load) and
// re-render as soon as it lands. Cleared on navigating away (openProject/
// showGrid) so it never outlives the detail view that started it.
let sourceScrapePollTimer = null;
function stopSourceScrapePolling() {
  if (sourceScrapePollTimer) { clearInterval(sourceScrapePollTimer); sourceScrapePollTimer = null; }
}
function startSourceScrapePollingIfNeeded(project) {
  stopSourceScrapePolling();
  if (project.sourceScrapeStatus !== "pending") return;
  sourceScrapePollTimer = setInterval(async () => {
    if (state.selectedId !== project.id) { stopSourceScrapePolling(); return; }
    try {
      const fresh = await api(`/api/projects/${project.id}`);
      if (state.selectedId !== project.id) { stopSourceScrapePolling(); return; }
      updateLocalProject(project.id, fresh);
      if (fresh.sourceScrapeStatus !== "pending") stopSourceScrapePolling();
      renderProjectDetail(fresh);
    } catch (e) {
      // Transient network hiccup — just try again next tick.
    }
  }, 4000);
}

function wireSourceSection(project) {
  const urlInput = document.getElementById("detailSourceUrlInput");
  const scrapeBtn = document.getElementById("btnSourceScrape");
  scrapeBtn?.addEventListener("click", () => launchSourceScrape(project, urlInput?.value));
  // Pasting a link to a supported site starts the scrape right away — no
  // separate click needed. (Unsupported sites still go through the button, so
  // the "site non pris en charge" message stays reachable.)
  urlInput?.addEventListener("paste", () => setTimeout(() => {
    const value = urlInput.value.trim();
    if (value !== project.sourceUrl && /^https?:\/\//i.test(value) && sourcePresetForUrl(value)) {
      launchSourceScrape(project, value);
    }
  }, 0));
  urlInput?.addEventListener("keydown", (evt) => {
    if (evt.key === "Enter") launchSourceScrape(project, urlInput.value);
  });

  // The weight/print-time fields only exist once a scrape has actually
  // produced a full section — the pre-import minimal form has none of these.
  if (project.sourceUrl) {
    const fields = [
      ["detailSourceWeightInput", "sourceEstimatedWeight"],
      ["detailSourcePrintTimeInput", "sourceEstimatedPrintTime"],
    ];
    for (const [inputId, fieldKey] of fields) {
      const input = document.getElementById(inputId);
      const save = () => flushDetailSave(project.id, () => ({ [fieldKey]: input.value.trim() }));
      input.addEventListener("input", () => scheduleDetailSave(save));
      input.addEventListener("blur", save);
    }
  }

  const instructionStrip = document.getElementById("instructionImagesStrip");
  if (instructionStrip) {
    const instructionFiles = sourceInstructionImageFiles(project);
    const lightboxItems = instructionFiles.map((f) => ({ kind: "image", url: `/api/files/${f.id}/original` }));
    instructionStrip.addEventListener("click", (evt) => {
      const item = evt.target.closest(".image-strip-item");
      if (!item) return;
      const index = instructionFiles.findIndex((f) => f.id === item.dataset.fileId);
      if (index >= 0) openLightbox(lightboxItems, index);
    });
  }

  startSourceScrapePollingIfNeeded(project);
}

// ── Fullscreen lightbox — shared by the main gallery strip and the
// "Instructions de montage" strip in the Source section, so both get
// click-to-enlarge with left/right navigation between that strip's own items. ──

function openLightbox(items, startIndex) {
  if (!items.length) return;
  let index = Math.min(Math.max(startIndex, 0), items.length - 1);

  const overlay = document.createElement("div");
  overlay.className = "lightbox-overlay";
  overlay.innerHTML = `
    <button class="lightbox-close" aria-label="Fermer">✕</button>
    ${items.length > 1 ? `
      <button class="lightbox-nav lightbox-prev" aria-label="Précédent">‹</button>
      <button class="lightbox-nav lightbox-next" aria-label="Suivant">›</button>
      <div class="lightbox-counter"></div>` : ""}
    <div class="lightbox-content"></div>`;
  document.body.appendChild(overlay);

  const content = overlay.querySelector(".lightbox-content");
  const counter = overlay.querySelector(".lightbox-counter");

  function render() {
    const item = items[index];
    content.innerHTML = item.kind === "video"
      ? `<video src="${item.url}" controls autoplay></video>`
      : `<img src="${item.url}" />`;
    if (counter) counter.textContent = `${index + 1} / ${items.length}`;
  }
  function close() {
    document.removeEventListener("keydown", onKeydown);
    overlay.remove();
  }
  function go(delta) {
    index = (index + delta + items.length) % items.length;
    render();
  }
  function onKeydown(evt) {
    if (evt.key === "Escape") close();
    else if (evt.key === "ArrowLeft") go(-1);
    else if (evt.key === "ArrowRight") go(1);
  }

  overlay.querySelector(".lightbox-close").addEventListener("click", close);
  overlay.querySelector(".lightbox-prev")?.addEventListener("click", () => go(-1));
  overlay.querySelector(".lightbox-next")?.addEventListener("click", () => go(1));
  // Only the backdrop itself closes it — clicking the image/video shouldn't.
  overlay.addEventListener("click", (evt) => { if (evt.target === overlay) close(); });
  document.addEventListener("keydown", onKeydown);

  render();
}

// ── Image/video gallery strip (natural aspect ratio, cover-setting via context menu) ──

// Imported instruction images are `renderImage`-role files like any photo —
// excluded here (shown in their own "Source" section strip instead) so they
// don't get mixed into the product photo gallery or picked as the cover.
// Shared between `imageStripHtml` (rendering) and `wireImageStrip` (the
// lightbox's item list) so the two never drift out of sync with each other.
function galleryMediaFiles(project) {
  const instructionNames = new Set(project.sourceInstructionImages || []);
  const media = (project.files || []).filter((f) => {
    if (f.fileRole !== "renderImage" && f.fileRole !== "video") return false;
    const bare = `${f.fileName}.${f.fileExtension}`;
    return !instructionNames.has(bare) && !instructionNames.has(relativeProjectPath(project, f));
  });
  const cover = project.coverImageFileName;
  return [...media].sort((a, b) => {
    const an = `${a.fileName}.${a.fileExtension}` === cover ? 0 : 1;
    const bn = `${b.fileName}.${b.fileExtension}` === cover ? 0 : 1;
    return an - bn;
  });
}

function imageStripHtml(project) {
  const ordered = galleryMediaFiles(project);
  if (ordered.length === 0) return "";
  const cover = project.coverImageFileName;
  return `
    <div class="image-strip" id="imageStrip">
      ${ordered.map((f) => {
        const fname = `${f.fileName}.${f.fileExtension}`;
        const isVideo = f.fileRole === "video";
        const isCover = !isVideo && fname === cover;
        return `<div class="image-strip-item ${isCover ? "is-cover" : ""}" data-file-id="${f.id}" data-filename="${escapeHtml(fname)}" ${isVideo ? 'data-role="video"' : ""}>
          ${isVideo
            ? `<video src="/api/files/${f.id}/original" controls preload="metadata" onerror="this.closest('.image-strip-item').remove()"></video>`
            : `<img src="/api/files/${f.id}/original" onerror="this.closest('.image-strip-item').remove()" />`}
          ${isCover ? `<div class="cover-star" title="Image principale">⭐</div>` : ""}
        </div>`;
      }).join("")}
    </div>`;
}

function wireImageStrip(project) {
  const strip = document.getElementById("imageStrip");
  if (!strip) return;

  // Videos already get a fullscreen button for free from the browser's own
  // <video controls> — only images open our lightbox, clicking a video plays/
  // pauses it in place like any native player.
  const media = galleryMediaFiles(project);
  const lightboxItems = media.map((f) => ({
    kind: f.fileRole === "video" ? "video" : "image",
    url: `/api/files/${f.id}/original`,
  }));
  strip.addEventListener("click", (evt) => {
    if (evt.target.tagName === "VIDEO") return;
    const item = evt.target.closest(".image-strip-item");
    if (!item || item.dataset.role === "video") return;
    const index = media.findIndex((f) => f.id === item.dataset.fileId);
    if (index >= 0) openLightbox(lightboxItems, index);
  });

  strip.addEventListener("contextmenu", (evt) => {
    const item = evt.target.closest(".image-strip-item");
    // Videos can't be the cover — let the browser's own <video> context menu
    // (save/playback speed/picture-in-picture) show instead of ours.
    if (!item || item.dataset.role === "video") return;
    evt.preventDefault();
    closeContextMenu();
    const isCover = item.classList.contains("is-cover");
    const menu = document.createElement("div");
    menu.className = "context-menu";
    menu.style.left = `${evt.clientX}px`;
    menu.style.top = `${evt.clientY}px`;
    menu.innerHTML = `<button data-act="cover" ${isCover ? "disabled" : ""}>Définir comme image principale</button>`;
    menu.querySelector('[data-act="cover"]').addEventListener("click", async () => {
      closeContextMenu();
      const filename = item.dataset.filename;
      try {
        await api(`/api/projects/${project.id}`, { method: "PATCH", body: JSON.stringify({ coverImageFileName: filename }) });
        project.coverImageFileName = filename;
        updateLocalProject(project.id, { coverImageFileName: filename, coverFileId: item.dataset.fileId });
        renderProjectDetail(project);
      } catch (e) {
        alert(`Échec : ${e.message}`);
      }
    });
    document.body.appendChild(menu);
    setTimeout(() => document.addEventListener("click", closeContextMenu, { once: true }), 0);
  });
}

// ── Actions: web-honest equivalents of Finder / slicer launch / SceneKit ──

function actionsSectionHtml(project, modelParts) {
  const downloadableFiles = (project.files || []).filter((f) => f.fileRole !== "renderImage" && f.fileRole !== "video");
  const localPath = computeLocalFolderPath(project);
  const pathButtonLabel = localPath ? "📁 Ouvrir le dossier local" : "📁 Copier le chemin du dossier";
  return `
    <div class="section">
      <div class="section-title">Actions</div>
      <div class="actions-row">
        <button class="btn btn-sm" id="btnCopyPath" title="${escapeHtml(localPath || project.folderPath)}">${pathButtonLabel}</button>
        ${modelParts.length ? `<button class="btn btn-sm" id="btnPreview3d">🧊 Visualiser en 3D</button>` : ""}
        ${downloadableFiles.length ? `<button class="btn btn-sm" id="btnDownloadParts">⬇ Télécharger les pièces</button>` : ""}
      </div>
      <div id="actionsMessage"></div>
    </div>`;
}

function flashActionMessage(text, isError) {
  const box = document.getElementById("actionsMessage");
  if (!box) return;
  box.innerHTML = `<div class="message ${isError ? "err" : "ok"}">${escapeHtml(text)}</div>`;
  setTimeout(() => { if (box.isConnected) box.innerHTML = ""; }, 3000);
}

function wireActionsSection(project, modelParts) {
  document.getElementById("btnCopyPath")?.addEventListener("click", async () => {
    const localPath = computeLocalFolderPath(project);
    if (localPath) {
      // Best-effort: some browsers (notably Safari on macOS) hand a file://
      // directory link off to Finder; others just show a file listing in a
      // new tab. Either way, the path is also copied so it's always usable.
      window.open(`file://${encodeURI(localPath)}`, "_blank");
    }
    try {
      await navigator.clipboard.writeText(localPath || project.folderPath);
      flashActionMessage(localPath ? "Dossier ouvert (si le navigateur le permet) — chemin aussi copié." : "Chemin copié dans le presse-papiers.");
    } catch (_) {
      flashActionMessage("Impossible de copier (autorisation presse-papiers refusée).", true);
    }
  });

  document.getElementById("btnPreview3d")?.addEventListener("click", (evt) => {
    if (modelParts.length === 1) {
      const f = modelParts[0];
      openViewer3D(f.id, `${f.fileName}.${f.fileExtension}`, f.kind);
      return;
    }
    openDropdownMenu(evt.currentTarget, modelParts.map((f) => ({
      label: `${escapeHtml(f.fileName)}.${escapeHtml(f.fileExtension)}`,
      onClick: () => openViewer3D(f.id, `${f.fileName}.${f.fileExtension}`, f.kind),
    })));
  });

  document.getElementById("btnDownloadParts")?.addEventListener("click", (evt) => {
    const downloadableFiles = (project.files || []).filter((f) => f.fileRole !== "renderImage" && f.fileRole !== "video");
    openDropdownMenu(evt.currentTarget, [
      { label: "Tous les fichiers", onClick: () => downloadableFiles.forEach((f) => window.open(`/api/files/${f.id}/download`, "_blank")) },
      ...downloadableFiles.map((f) => ({
        label: `${escapeHtml(f.fileName)}.${escapeHtml(f.fileExtension)}`,
        onClick: () => window.open(`/api/files/${f.id}/download`, "_blank"),
      })),
    ]);
  });
}

// ── Shopify (rich match display + manual assignment + sync) ──

function shopifyLowestPrice(product) {
  const prices = (product.variants || []).map((v) => parseFloat(v.price)).filter((n) => !Number.isNaN(n));
  return prices.length ? Math.min(...prices) : null;
}

/// Single price for a one-variant product, "min–max €" range for several.
function shopifyPriceSummary(product) {
  const prices = (product.variants || []).map((v) => parseFloat(v.price)).filter((n) => !Number.isNaN(n));
  if (!prices.length) return "";
  const min = Math.min(...prices), max = Math.max(...prices);
  return min === max ? formatEur(min) : `${formatEur(min)}–${formatEur(max)}`;
}

/// Strips tags via regex rather than the common "temp <div>.innerHTML then
/// read .textContent" trick — that still creates real elements (e.g. <img
/// onerror>), so it can execute attacker-controlled markup even though the
/// div itself is never attached to the document. body_html comes from
/// Shopify, which the user controls, but there's no reason to trust it more
/// than any other external data.
function stripHtml(html) {
  return (html || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}
function shopifyDescriptionSnippet(product, maxLen = 160) {
  const text = stripHtml(product.bodyHtml);
  return text.length > maxLen ? `${text.slice(0, maxLen).trim()}…` : text;
}

function shopifySectionHtml(project) {
  if (!state.shopifyConfigured) {
    return `
      <div class="section">
        <div class="section-title">Shopify</div>
        <div class="empty">Non configuré — réglez la boutique dans Réglages → Shopify.</div>
      </div>`;
  }
  if (state.shopifyProducts.length === 0) {
    return `
      <div class="section">
        <div class="section-title">Shopify</div>
        <div class="empty">Aucun produit synchronisé.</div>
        <button class="btn btn-sm" id="btnShopifySync" style="margin-top:8px">🔄 Synchroniser</button>
        <div id="shopifySectionMessage"></div>
      </div>`;
  }
  const { product, guessed } = matchShopifyProductInfo(project.name, project.shopifyProductId);
  return `
    <div class="section">
      <div class="section-title">Shopify</div>
      ${guessed ? `
        <div class="message hint" style="display:flex; align-items:center; gap:8px; flex-wrap:wrap">
          <span>🔍 Correspondance devinée par nom, pas encore confirmée.</span>
          <button class="btn btn-sm" id="btnConfirmShopifyMatch">Confirmer ce produit</button>
        </div>` : ""}
      ${product ? `
        <div class="shopify-match">
          <span class="dot ${product.status === "active" ? "on" : "off"}"></span>
          <div class="shopify-match-body">
            <div class="shopify-match-title">${escapeHtml(product.title)}</div>
            <div class="shopify-match-meta">${escapeHtml(SHOPIFY_STATUS_LABEL[product.status] || product.status)}${shopifyPriceSummary(product) ? ` · ${shopifyPriceSummary(product)}` : ""}${product.productType ? ` · ${escapeHtml(product.productType)}` : ""}</div>
          </div>
          <a class="btn btn-sm" href="https://${escapeHtml(state.shopifyStoreDomain)}/products/${escapeHtml(product.handle)}" target="_blank" rel="noopener">Voir</a>
        </div>
        ${shopifyDescriptionSnippet(product) ? `<p class="shopify-match-desc">${escapeHtml(shopifyDescriptionSnippet(product))}</p>` : ""}
        ${product.variants.length > 1 ? `
          <div class="shopify-variant-list">
            ${product.variants.map((v) => `<span class="shopify-variant-chip">${escapeHtml(v.title)} · ${formatEur(Number(v.price))}${v.sku ? ` · ${escapeHtml(v.sku)}` : ""}</span>`).join("")}
          </div>` : ""}
        ${product.collections.length ? `
          <div class="shopify-variant-list">
            ${product.collections.map((c) => `<span class="shopify-variant-chip">📁 ${escapeHtml(c.title)}</span>`).join("")}
          </div>` : ""}
        ${product.category ? `<div class="shopify-match-meta">🏷️ ${escapeHtml(product.category.name)}</div>` : ""}
        ${product.images.length ? `
          <div class="shopify-image-strip">
            ${product.images.slice(0, 6).map((img) => `<img src="${escapeHtml(img.src)}" alt="${escapeHtml(img.alt || "")}" loading="lazy" />`).join("")}
            ${product.images.length > 6 ? `<span class="shopify-image-more">+${product.images.length - 6}</span>` : ""}
          </div>` : ""}
        ` : `<div class="empty">Non publié sur Shopify.</div>`}
      <div class="field" style="margin-top:10px">
        <label>Assignation manuelle</label>
        <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap">
          <select id="shopifyManualSelect" style="flex:1; min-width:120px">
            <option value="">Auto (par nom)</option>
            ${state.shopifyProducts.map((p) => `<option value="${p.id}" ${String(p.id) === (project.shopifyProductId || "") ? "selected" : ""}>${escapeHtml(p.title)}</option>`).join("")}
          </select>
          <button class="btn btn-sm" id="btnCreateFromExisting" style="white-space:nowrap; flex-shrink:0">✨ Créer un produit à partir de…</button>
        </div>
      </div>
      <button class="btn btn-sm" id="btnShopifySync" style="margin-top:8px">🔄 Resynchroniser</button>
      <div id="shopifySectionMessage"></div>
    </div>`;
}

function wireShopifySection(project) {
  document.getElementById("btnConfirmShopifyMatch")?.addEventListener("click", async () => {
    const { product } = matchShopifyProductInfo(project.name, project.shopifyProductId);
    if (!product) return;
    const msg = document.getElementById("shopifySectionMessage");
    try {
      await api(`/api/projects/${project.id}`, { method: "PATCH", body: JSON.stringify({ shopifyProductId: String(product.id) }) });
      project.shopifyProductId = String(product.id);
      updateLocalProject(project.id, { shopifyProductId: String(product.id) });
      renderProjectDetail(project);
    } catch (e) {
      msg.innerHTML = `<div class="message err">Échec : ${escapeHtml(e.message)}</div>`;
    }
  });
  document.getElementById("shopifyManualSelect")?.addEventListener("change", async (evt) => {
    const value = evt.target.value;
    const msg = document.getElementById("shopifySectionMessage");
    try {
      await api(`/api/projects/${project.id}`, { method: "PATCH", body: JSON.stringify({ shopifyProductId: value }) });
      project.shopifyProductId = value || null;
      updateLocalProject(project.id, { shopifyProductId: value || null });
      renderProjectDetail(project);
    } catch (e) {
      msg.innerHTML = `<div class="message err">Échec : ${escapeHtml(e.message)}</div>`;
    }
  });
  document.getElementById("btnShopifySync")?.addEventListener("click", async () => {
    const msg = document.getElementById("shopifySectionMessage");
    msg.innerHTML = `<div class="hint">Synchronisation…</div>`;
    try {
      await api("/api/shopify/sync", { method: "POST" });
      await onLibraryChanged();
    } catch (e) {
      msg.innerHTML = `<div class="message err">Échec : ${escapeHtml(e.message)}</div>`;
    }
  });

  // Same "Dupliquer un produit" flow as Réglages → Shopify, just relocated
  // next to the manual assignment picker — e.g. from "Casque Power Ranger
  // Noir", pick "…Jaune" as the template and get a prefilled draft. The
  // difference here: the new product is linked to *this* project automatically,
  // sparing the extra trip to the manual-assignment select afterwards.
  document.getElementById("btnCreateFromExisting")?.addEventListener("click", () => {
    const instructionNames = new Set(project.sourceInstructionImages || []);
    const projectImages = (project.files || [])
      .filter((f) => f.fileRole === "renderImage" && !instructionNames.has(`${f.fileName}.${f.fileExtension}`))
      .map((f) => ({ id: f.id, url: `/api/files/${f.id}/thumbnail`, filename: `${f.fileName}.${f.fileExtension}` }));
    openDuplicateProductModal({
      contextHint: `Le produit créé sera automatiquement associé à « ${project.name} ».`,
      projectImages,
      onCreated: async (product) => {
        await api(`/api/projects/${project.id}`, { method: "PATCH", body: JSON.stringify({ shopifyProductId: String(product.id) }) });
      },
    });
  });
}

// ── Print estimate (per file, client-side PrintEstimator, persisted manual work) ──

function estimateSectionHtml(project) {
  // Every 3MF file is listed here, even ones a scan hasn't parsed yet (or failed to) —
  // those just render as "pas de statistiques" instead of vanishing silently.
  const threeMFFiles = (project.files || []).filter((f) => f.kind === "threeMF");
  if (threeMFFiles.length === 0) {
    return `
      <div class="section">
        <div class="section-title">Estimation d'impression</div>
        <div class="empty">Aucun fichier 3MF dans ce projet.</div>
      </div>`;
  }
  if (state.printers.length === 0 || state.materials.length === 0) {
    return `
      <div class="section">
        <div class="section-title">Estimation d'impression</div>
        <div class="empty">Configurez au moins une imprimante et un matériau dans Réglages → Matériel.</div>
      </div>`;
  }
  const printerId = getPersistedEstimatePrinterId();
  const materialId = getPersistedEstimateMaterialId();
  return `
    <div class="section">
      <div class="section-title">Estimation d'impression</div>
      <div class="form-grid">
        ${threeMFFiles.length > 1 ? `
          <div class="field">
            <label>Fichier 3MF</label>
            <select id="estimateFileSelect">
              <option value="all" ${detailState.estimateFileId === "all" ? "selected" : ""}>Tous (${threeMFFiles.length} fichiers)</option>
              ${threeMFFiles.map((f) => `<option value="${f.id}" ${detailState.estimateFileId === f.id ? "selected" : ""}>${escapeHtml(f.fileName)}.${escapeHtml(f.fileExtension)}${f.meshStats ? "" : " — pas de statistiques"}</option>`).join("")}
            </select>
          </div>` : ""}
        <div class="field"><label>Imprimante</label><select id="estimatePrinterSelect">${selectOptionsHtml(state.printers, printerId)}</select></div>
        <div class="field"><label>Matériau</label><select id="estimateMaterialSelect">${selectOptionsHtml(state.materials, materialId)}</select></div>
      </div>
      <div id="estimateResults"></div>
    </div>`;
}

/// Which plate's stats to estimate for a file: the one explicitly picked in
/// detailState.platePerFile, falling back to plate 0 (meshStats) for single-plate files
/// or when nothing's been picked yet.
function selectedPlateStats(file) {
  if (!file.plateStats || file.plateStats.length < 2) return file.meshStats || null;
  const idx = detailState.platePerFile[file.id] ?? 0;
  return file.plateStats.find((p) => p.plateIndex === idx) || file.meshStats || null;
}

function estimateUnavailableRowHtml(file) {
  return `
    <div class="estimate-card estimate-unavailable">
      <div class="estimate-file-name">${escapeHtml(file.fileName)}.${escapeHtml(file.fileExtension)}</div>
      <div class="empty">Pas de statistiques de maillage — relancez un scan.</div>
    </div>`;
}

// Slicer prediction stored in the 3MF itself (slice_info.config), for the
// given plate — null when the file wasn't saved sliced.
function slicedPlate(file, plateIndex) {
  return (file.slicedStats || []).find((p) => p.plateIndex === (plateIndex ?? 0)) || null;
}

function slicedTooltip(sliced) {
  const parts = ["Valeur du slicer, enregistrée dans le fichier"];
  if (sliced.printerModelId) parts.push(`imprimante ${sliced.printerModelId}`);
  if (sliced.nozzleDiameterMM) parts.push(`buse ${sliced.nozzleDiameterMM} mm`);
  if (sliced.slicerVersion) parts.push(`v${sliced.slicerVersion}`);
  return parts.join(" · ");
}

// Priority for display: measured print (✅) > slicer prediction stored in
// the file (🔪) > geometry-based estimate. Costs are rescaled from the
// estimate's own €/g and €/s rates rather than needing printer/material here.
function effectiveEstimate(file, est, plateIndex) {
  const actualTimeSec = file.printParams?.actualPrintTimeSec;
  const actualWeightG = file.printParams?.actualFilamentGrams;
  const sliced = slicedPlate(file, plateIndex);
  const weightG = actualWeightG ?? sliced?.filamentGrams ?? est.filamentWeightG;
  const printTimeSeconds = actualTimeSec ?? sliced?.printTimeSec ?? est.printTimeSeconds;
  const lengthM = actualWeightG == null && sliced?.filamentMeters != null ? sliced.filamentMeters : est.filamentLengthM;
  const filamentRate = est.filamentWeightG > 0 ? est.filamentCostEur / est.filamentWeightG : 0;
  const timeRate = est.printTimeSeconds > 0 ? est.timeCostEur / est.printTimeSeconds : 0;
  const filamentCostEur = weightG * filamentRate;
  const timeCostEur = printTimeSeconds * timeRate;
  return {
    weightG, printTimeSeconds, filamentCostEur, timeCostEur,
    totalCostEur: filamentCostEur + timeCostEur + est.manualCostEur,
    lengthM,
    isActualWeight: actualWeightG != null, isActualTime: actualTimeSec != null,
    isSlicedWeight: actualWeightG == null && sliced != null,
    isSlicedTime: actualTimeSec == null && sliced != null,
    sliced,
  };
}

function actualPrintDataHtml(file, level) {
  const actualTimeSec = file.printParams?.actualPrintTimeSec;
  const actualWeightG = file.printParams?.actualFilamentGrams;
  return `
    <div class="actual-print-block">
      <div class="estimate-file-name">🎯 Impression réelle</div>
      <div class="segmented" data-file-id="${file.id}">
        ${MANUAL_WORK_LEVELS.map((k) => `<button class="seg-btn ${k === level ? "active" : ""}" data-level="${k}">${MANUAL_WORK_LABEL[k]}</button>`).join("")}
      </div>
      <div class="form-grid">
        <div class="field">
          <label>Temps réel (h)</label>
          <input type="number" min="0" step="0.25" class="actual-time-input" data-file-id="${file.id}" value="${actualTimeSec != null ? (actualTimeSec / 3600).toFixed(2) : ""}" placeholder="ex. 2.5" />
        </div>
        <div class="field">
          <label>Filament réel (g)</label>
          <input type="number" min="0" step="0.1" class="actual-weight-input" data-file-id="${file.id}" value="${actualWeightG ?? ""}" placeholder="ex. 187" />
        </div>
      </div>
    </div>`;
}

function estimateCardHtml(file, est, stats) {
  const level = detailState.manualWorkPerFile[file.id] || "aucun";
  const eff = effectiveEstimate(file, est, stats.plateIndex);
  const slicedMark = eff.sliced ? ` <span title="${escapeHtml(slicedTooltip(eff.sliced))}">🔪</span>` : "";
  const hasMultiplePlates = file.plateStats && file.plateStats.length > 1;
  return `
    <div class="estimate-card">
      <div class="estimate-file-name">${escapeHtml(file.fileName)}.${escapeHtml(file.fileExtension)}</div>
      ${hasMultiplePlates ? `
        <div class="field plate-field">
          <label>Plateau (${file.plateStats.length} détectés)</label>
          <select class="plate-select" data-file-id="${file.id}">
            ${file.plateStats.map((p) => `<option value="${p.plateIndex}" ${p.plateIndex === stats.plateIndex ? "selected" : ""}>Plateau ${p.plateIndex + 1}</option>`).join("")}
          </select>
        </div>` : ""}
      <div class="estimate-grid">
        <span>⚖️ ${eff.weightG.toFixed(0)} g${eff.isActualWeight ? " ✅" : eff.isSlicedWeight ? slicedMark : ""}</span>
        <span>📏 ${eff.lengthM.toFixed(1)} m</span>
        <span>⏱ ${formatDuration(eff.printTimeSeconds)}${eff.isActualTime ? " ✅" : eff.isSlicedTime ? slicedMark : ""}</span>
        <span>📚 ${est.layerCount} couches</span>
      </div>
      <div class="estimate-fit ${est.fitsOnBed ? "ok" : "bad"}">${est.fitsOnBed ? `✅ Tient sur ${escapeHtml(est.printerName)}` : `❌ Ne tient pas sur ${escapeHtml(est.printerName)}`}</div>
      <div class="cost-breakdown">
        <div class="cost-row"><span>Filament</span><span>${formatEur(eff.filamentCostEur)}</span></div>
        <div class="cost-row"><span>Machine</span><span>${formatEur(eff.timeCostEur)}</span></div>
        <div class="cost-row"><span>Manutention</span><span>${formatEur(est.manualCostEur)}</span></div>
        <div class="cost-row total"><span>Total</span><span>${formatEur(eff.totalCostEur)}</span></div>
      </div>
      ${actualPrintDataHtml(file, level)}
    </div>`;
}

function totalEstimateCardHtml(total) {
  const totalCost = total.filamentCostEur + total.timeCostEur + total.manualCostEur;
  return `
    <div class="estimate-card estimate-total">
      <div class="estimate-file-name">Total</div>
      <div class="estimate-grid">
        <span>⚖️ ${total.filamentWeightG.toFixed(0)} g</span>
        <span>📏 ${total.filamentLengthM.toFixed(1)} m</span>
        <span>⏱ ${formatDuration(total.printTimeSeconds)}</span>
        <span>📚 ${total.layerCount} couches</span>
      </div>
      <div class="estimate-fit ${total.fitsOnBed ? "ok" : "bad"}">${total.fitsOnBed ? "✅ Toutes les pièces tiennent" : "❌ Au moins une pièce ne tient pas"}</div>
      <div class="cost-breakdown">
        <div class="cost-row"><span>Filament</span><span>${formatEur(total.filamentCostEur)}</span></div>
        <div class="cost-row"><span>Machine</span><span>${formatEur(total.timeCostEur)}</span></div>
        <div class="cost-row"><span>Manutention</span><span>${formatEur(total.manualCostEur)}</span></div>
        <div class="cost-row total"><span>Total</span><span>${formatEur(totalCost)}</span></div>
      </div>
    </div>`;
}

function renderEstimateResults(project) {
  const box = document.getElementById("estimateResults");
  if (!box) return;
  const threeMFFiles = (project.files || []).filter((f) => f.kind === "threeMF");
  const printer = state.printers.find((p) => p.id === document.getElementById("estimatePrinterSelect")?.value);
  const material = state.materials.find((m) => m.id === document.getElementById("estimateMaterialSelect")?.value);
  if (!printer || !material) { box.innerHTML = `<div class="empty">Aucune imprimante/matériau sélectionné.</div>`; return; }

  const selectedFiles = detailState.estimateFileId === "all" ? threeMFFiles : threeMFFiles.filter((f) => f.id === detailState.estimateFileId);

  const rows = [];
  const unavailable = [];
  for (const f of selectedFiles) {
    const stats = selectedPlateStats(f);
    if (!stats) { unavailable.push(f); continue; }
    const level = detailState.manualWorkPerFile[f.id] || "aucun";
    rows.push({ file: f, stats, est: estimatePrint(stats, printer, material, MANUAL_WORK_COST_EUR[level]) });
  }

  let html = rows.map(({ file, est, stats }) => estimateCardHtml(file, est, stats)).join("");
  html += unavailable.map((f) => estimateUnavailableRowHtml(f)).join("");
  if (rows.length > 1) {
    // Effective (actual-prioritized) per-file values, so the total matches
    // what each card above actually shows rather than the raw geometry estimate.
    const effectiveRows = rows.map(({ file, est, stats }) => {
      const eff = effectiveEstimate(file, est, stats.plateIndex);
      return { ...est, filamentWeightG: eff.weightG, filamentLengthM: eff.lengthM, printTimeSeconds: eff.printTimeSeconds,
               filamentCostEur: eff.filamentCostEur, timeCostEur: eff.timeCostEur };
    });
    html += totalEstimateCardHtml(totalEstimate(effectiveRows));
  }
  box.innerHTML = html;
  wireEstimateResultEvents(project);
}

function wireEstimateResultEvents(project) {
  const box = document.getElementById("estimateResults");
  box.querySelectorAll(".segmented").forEach((seg) => {
    seg.addEventListener("click", (evt) => {
      const btn = evt.target.closest(".seg-btn");
      if (!btn) return;
      const fileId = seg.dataset.fileId;
      const level = btn.dataset.level;
      detailState.manualWorkPerFile[fileId] = level;
      renderEstimateResults(project);
      api(`/api/files/${fileId}`, { method: "PATCH", body: JSON.stringify({ manualWorkLevel: level }) })
        .catch((e) => console.error("Échec de la sauvegarde du niveau de travail manuel", e));
    });
  });
  box.querySelectorAll(".plate-select").forEach((sel) => {
    sel.addEventListener("change", (evt) => {
      detailState.platePerFile[sel.dataset.fileId] = Number(evt.target.value);
      renderEstimateResults(project);
    });
  });
  box.querySelectorAll(".actual-time-input").forEach((input) => {
    input.addEventListener("change", () => {
      const hours = Number(input.value);
      saveActualPrintData(project, input.dataset.fileId, {
        actualPrintTimeSec: Number.isFinite(hours) && hours > 0 ? Math.round(hours * 3600) : null,
      });
    });
  });
  box.querySelectorAll(".actual-weight-input").forEach((input) => {
    input.addEventListener("change", () => {
      const grams = Number(input.value);
      saveActualPrintData(project, input.dataset.fileId, {
        actualFilamentGrams: Number.isFinite(grams) && grams > 0 ? grams : null,
      });
    });
  });
}

// Real/measured print data (real slicer output, a scale at the printer) —
// takes priority over the geometry-based estimate once set. `null` is sent
// when the field is cleared, but the server only ever *sets* these fields
// (same convention as `manualWorkLevel`), so clearing here doesn't clear it
// server-side — a full reload will show the previously saved value again.
async function saveActualPrintData(project, fileId, patch) {
  try {
    const updatedFile = await api(`/api/files/${fileId}`, { method: "PATCH", body: JSON.stringify(patch) });
    const f = (project.files || []).find((pf) => pf.id === fileId);
    if (f) f.printParams = updatedFile.printParams;
    renderEstimateResults(project);
  } catch (e) {
    console.error("Échec de la sauvegarde des données réelles", e);
  }
}

function wireEstimateSection(project) {
  if (!document.getElementById("estimateResults")) return;
  document.getElementById("estimateFileSelect")?.addEventListener("change", (evt) => {
    detailState.estimateFileId = evt.target.value;
    renderEstimateResults(project);
  });
  document.getElementById("estimatePrinterSelect")?.addEventListener("change", (evt) => {
    localStorage.setItem(ESTIMATE_PRINTER_KEY, evt.target.value);
    renderEstimateResults(project);
  });
  document.getElementById("estimateMaterialSelect")?.addEventListener("change", (evt) => {
    localStorage.setItem(ESTIMATE_MATERIAL_KEY, evt.target.value);
    renderEstimateResults(project);
  });
  renderEstimateResults(project);
}

// ── File lists grouped by role (matches roleDisplayOrder in ProjectDetailView.swift) ──

function detailFileRowHtml(file) {
  const icon = FILE_ROLE_ICON[file.fileRole] ?? "📦";
  const thumbUrl = file.kind === "threeMF" ? `/api/files/${file.id}/thumbnail` : null;
  const canPreview = file.fileRole === "modelPart" && VIEWABLE_KINDS.has(file.kind);
  return `
    <div class="detail-file-row">
      <div class="thumb-box">
        ${thumbUrl ? `<img src="${thumbUrl}" onerror="this.replaceWith(Object.assign(document.createElement('span'),{textContent:'${icon}'}))" />` : icon}
      </div>
      <div class="detail-file-info">
        <div class="detail-file-name">${escapeHtml(file.fileName)}<span class="ext">.${escapeHtml(file.fileExtension)}</span></div>
        <div class="detail-file-meta">${formatBytes(file.fileSize)}</div>
      </div>
      <div class="detail-file-actions">
        ${canPreview ? `<button class="icon-btn" data-preview3d="${file.id}" data-filename="${escapeHtml(file.fileName)}.${escapeHtml(file.fileExtension)}" data-kind="${file.kind}" title="Visualiser en 3D">🧊</button>` : ""}
        <a class="icon-btn" href="/api/files/${file.id}/download" download title="Télécharger">⬇</a>
      </div>
    </div>`;
}

function fileSectionHtml(role, files) {
  return `
    <div class="section">
      <div class="section-title">${FILE_ROLE_ICON[role]} ${FILE_ROLE_LABELS[role]}</div>
      <div class="detail-file-list">${files.map((f) => detailFileRowHtml(f)).join("")}</div>
    </div>`;
}

function fileListSectionsHtml(project) {
  const files = project.files || [];
  return FILE_ROLE_ORDER.map((role) => {
    const roleFiles = files.filter((f) => f.fileRole === role);
    return roleFiles.length ? fileSectionHtml(role, roleFiles) : "";
  }).join("");
}

function wireFileListEvents() {
  document.querySelectorAll("[data-preview3d]").forEach((btn) => {
    btn.addEventListener("click", () => openViewer3D(btn.dataset.preview3d, btn.dataset.filename, btn.dataset.kind));
  });
}

// ───────────────────────── Settings (menu Réglages) ─────────────────────────
// Mirrors the macOS app's Settings window (SettingsView.swift): Bibliothèque
// (scan), Matériel (imprimantes/matériaux), Shopify, À propos.

const SETTINGS_TABS = [
  { id: "library", label: "Bibliothèque" },
  { id: "hardware", label: "Matériel" },
  { id: "shopify", label: "Shopify" },
  { id: "account", label: "Compte" },
  { id: "about", label: "À propos" },
];

function setSettingsButtonActive(active) {
  document.getElementById("btnSettings").classList.toggle("active", active);
}

async function openSettings(tab) {
  stopSourceScrapePolling();
  state.view = "settings";
  state.selectedId = null;
  setDetailWide(false);
  if (tab) state.settingsTab = tab;
  renderSidebar();
  setSettingsButtonActive(true);

  const detail = document.getElementById("detail");
  detail.innerHTML = `<div class="placeholder">Chargement des réglages…</div>`;
  try {
    const overview = await api("/api/settings");
    renderSettings(overview);
  } catch (e) {
    detail.innerHTML = `<div class="message err">Impossible de charger les réglages : ${escapeHtml(e.message)}</div>`;
  }
}

function renderSettings(overview) {
  const detail = document.getElementById("detail");
  detail.innerHTML = `
    <h1 class="project-title">Réglages</h1>
    <div class="settings-tabs">
      ${SETTINGS_TABS.map((t) => `<button class="settings-tab ${t.id === state.settingsTab ? "active" : ""}" data-tab="${t.id}">${t.label}</button>`).join("")}
    </div>
    <div id="settingsBody"></div>
  `;
  for (const tabBtn of detail.querySelectorAll(".settings-tab")) {
    tabBtn.addEventListener("click", () => {
      state.settingsTab = tabBtn.dataset.tab;
      history.replaceState(null, "", `#/settings/${state.settingsTab}`);
      lastRenderedHash = location.hash;
      renderSettings(overview);
    });
  }
  const body = document.getElementById("settingsBody");
  switch (state.settingsTab) {
    case "library": body.innerHTML = renderLibraryTabHtml(overview); wireLibraryTab(overview); break;
    case "hardware": body.innerHTML = renderHardwareTabHtml(); wireHardwareTab(); break;
    case "shopify": body.innerHTML = renderShopifyTabHtml(overview); wireShopifyTab(overview); break;
    case "account": body.innerHTML = renderAccountTabHtml(); wireAccountTab(); break;
    case "about": body.innerHTML = renderAboutTabHtml(overview); break;
  }
}

// ── Bibliothèque tab ──

function renderLibraryTabHtml(overview) {
  return `
    <div class="section">
      <div class="section-title">Média</div>
      <div class="setting-row">
        <div><div class="label">Répertoire média</div><div class="hint">Point de montage générique, fixé au démarrage du conteneur (PRINTPLEX_MEDIA_PATH)</div></div>
        <span class="value">${escapeHtml(overview.mediaPath)}</span>
      </div>
      <div class="setting-row">
        <div><div class="label">Données du serveur</div><div class="hint">Base SQLite et cache de vignettes</div></div>
        <span class="value">${escapeHtml(overview.dataPath)}</span>
      </div>
      <div class="setting-row">
        <div><div class="label">Chemin local</div><div class="hint">Chemin réel sur cette machine correspondant au répertoire média ci-dessus — permet au bouton "Ouvrir le dossier" d'un projet de pointer au bon endroit. Propre à ce navigateur : à régler séparément sur chaque machine utilisée pour consulter le tableau de bord.</div></div>
        <input id="settingsLocalMediaPath" value="${escapeHtml(localRootPath())}" placeholder="ex. /Volumes/NAS/PrintPlex" style="max-width:280px" autocomplete="off" />
      </div>
    </div>

    <div class="section">
      <div class="section-title">Bibliothèques <button class="btn btn-sm" id="btnAddLibrary">+ Ajouter</button></div>
      <div class="hint" style="margin-bottom:10px">Dossiers sous le répertoire média à scanner — comme les bibliothèques Plex.</div>
      <div class="entity-list" id="libraryList"><div class="empty">Chargement…</div></div>
    </div>

    <div class="section">
      <div class="section-title">Scan</div>
      <div class="setting-row">
        <div class="label">Scan automatique</div>
        <input type="checkbox" class="toggle" id="toggleAutoScan" ${overview.autoScanEnabled ? "checked" : ""} />
      </div>
      <div class="setting-row" id="intervalRow" style="${overview.autoScanEnabled ? "" : "display:none"}">
        <div class="label">Intervalle</div>
        <select id="selectInterval">
          <option value="30" ${overview.scanIntervalMinutes === 30 ? "selected" : ""}>30 minutes</option>
          <option value="60" ${overview.scanIntervalMinutes === 60 ? "selected" : ""}>1 heure</option>
          <option value="120" ${overview.scanIntervalMinutes === 120 ? "selected" : ""}>2 heures</option>
          <option value="360" ${overview.scanIntervalMinutes === 360 ? "selected" : ""}>6 heures</option>
        </select>
      </div>
      <div class="setting-row">
        <div>
          <div class="label">Surveillance en temps réel (FSEvents)</div>
          <div class="hint">Non applicable en mode serveur (Linux) — remplacée par le scan périodique ci-dessus.</div>
        </div>
        <input type="checkbox" class="toggle" disabled />
      </div>
      <div class="setting-row">
        <div class="label">Dernier scan</div>
        <span class="value" id="settingsLastScan">–</span>
      </div>
      <button class="btn btn-primary btn-sm" id="btnScanFromSettings" style="margin-top:8px">Scanner maintenant</button>
    </div>
    <div id="scanSettingsMessage"></div>
  `;
}

function wireLibraryTab(overview) {
  api("/api/scan/status").then((s) => {
    document.getElementById("settingsLastScan").textContent = formatDate(s.lastScanDate);
  }).catch(() => {});

  renderLibraryList();
  document.getElementById("btnAddLibrary").addEventListener("click", () => openLibraryModal());

  const toggle = document.getElementById("toggleAutoScan");
  const intervalRow = document.getElementById("intervalRow");
  const select = document.getElementById("selectInterval");
  const msg = document.getElementById("scanSettingsMessage");

  async function saveScanSettings(patch) {
    try {
      await api("/api/settings/scan", { method: "PATCH", body: JSON.stringify(patch) });
      msg.innerHTML = `<div class="message ok">Enregistré.</div>`;
    } catch (e) {
      msg.innerHTML = `<div class="message err">Échec : ${escapeHtml(e.message)}</div>`;
    }
  }

  toggle.addEventListener("change", () => {
    intervalRow.style.display = toggle.checked ? "" : "none";
    saveScanSettings({ autoScanEnabled: toggle.checked });
  });
  select.addEventListener("change", () => {
    saveScanSettings({ scanIntervalMinutes: Number(select.value) });
  });
  document.getElementById("btnScanFromSettings").addEventListener("click", triggerScan);

  // Per-browser (localStorage), not per-server — see LOCAL_ROOT_PATH_KEY.
  // No debounce needed, it's an instant local write, no network round trip.
  const localPathInput = document.getElementById("settingsLocalMediaPath");
  const saveLocalPath = () => {
    localStorage.setItem(LOCAL_ROOT_PATH_KEY, localPathInput.value.trim());
    msg.innerHTML = `<div class="message ok">Enregistré (sur cette machine).</div>`;
  };
  localPathInput.addEventListener("input", saveLocalPath);
}

// ── Bibliothèques (Plex-style folder list, under the "Bibliothèque" tab) ──

function libraryRowHtml(lib) {
  const pathLabel = lib.relativePath ? `/${lib.relativePath}` : "(racine du répertoire média)";
  return `
    <div class="entity-row" data-id="${lib.id}">
      <div style="flex:1">
        <div class="entity-name">${escapeHtml(lib.name)}</div>
        <div class="entity-meta">${escapeHtml(pathLabel)}</div>
      </div>
      <button class="icon-btn btn-delete-library" title="Supprimer">🗑</button>
    </div>`;
}

async function renderLibraryList() {
  const listEl = document.getElementById("libraryList");
  if (!listEl) return;
  try {
    const libraries = await api("/api/libraries");
    listEl.innerHTML = libraries.length
      ? libraries.map(libraryRowHtml).join("")
      : `<div class="empty">Aucune bibliothèque — ajoutez un dossier pour commencer le scan.</div>`;
    for (const row of listEl.querySelectorAll(".entity-row")) {
      row.querySelector(".btn-delete-library").addEventListener("click", () => deleteLibrary(row.dataset.id));
    }
  } catch (e) {
    listEl.innerHTML = `<div class="message err">${escapeHtml(e.message)}</div>`;
  }
}

async function deleteLibrary(id) {
  if (!confirm("Supprimer cette bibliothèque ? Ses projets seront retirés de l'index au prochain scan (les fichiers sur disque ne sont pas touchés).")) return;
  try {
    await api(`/api/libraries/${id}`, { method: "DELETE" });
    await renderLibraryList();
  } catch (e) {
    alert(`Échec : ${e.message}`);
  }
}

/// Folder-picker modal for adding a library — mirrors Plex's "browse for
/// folder" dialog: breadcrumb navigation over the media root via
/// GET /api/libraries/browse, plus a manual path field for typing directly.
function openLibraryModal() {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal">
      <h2>Nouvelle bibliothèque</h2>
      <div class="field" style="margin-bottom:10px">
        <label>Nom</label>
        <input id="libNameInput" value="Nouvelle bibliothèque" />
      </div>
      <label class="hint">Dossier</label>
      <div id="libBrowserBreadcrumb" style="margin:4px 0 8px; font-size:12px"></div>
      <div id="libBrowserList" class="entity-list" style="max-height:200px; overflow-y:auto; margin-bottom:10px"></div>
      <div class="field">
        <label>Chemin sélectionné (relatif au répertoire média)</label>
        <input id="libPathInput" value="" />
      </div>
      <div id="libraryModalMessage"></div>
      <div class="modal-actions">
        <button type="button" class="btn btn-sm" id="btnCancelLibrary">Annuler</button>
        <button type="button" class="btn btn-primary btn-sm" id="btnConfirmLibrary">Ajouter</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  async function loadBrowse(path) {
    const listEl = document.getElementById("libBrowserList");
    const msgBox = document.getElementById("libraryModalMessage");
    msgBox.innerHTML = "";
    try {
      const browse = await api(`/api/libraries/browse?path=${encodeURIComponent(path)}`);
      document.getElementById("libPathInput").value = browse.path;

      const segments = browse.path ? browse.path.split("/") : [];
      let crumbHtml = `<button class="btn btn-sm browse-crumb" data-path="">Racine</button>`;
      segments.forEach((seg, i) => {
        const segPath = segments.slice(0, i + 1).join("/");
        crumbHtml += ` / <button class="btn btn-sm browse-crumb" data-path="${escapeHtml(segPath)}">${escapeHtml(seg)}</button>`;
      });
      document.getElementById("libBrowserBreadcrumb").innerHTML = crumbHtml;

      listEl.innerHTML = browse.directories.length
        ? browse.directories.map((d) => {
            const childPath = browse.path ? `${browse.path}/${d}` : d;
            return `<button class="entity-row browse-dir" data-path="${escapeHtml(childPath)}" style="width:100%; text-align:left; cursor:pointer">
              <span style="flex:1">📁 ${escapeHtml(d)}</span>
            </button>`;
          }).join("")
        : `<div class="empty">Aucun sous-dossier</div>`;

      for (const btn of overlay.querySelectorAll(".browse-dir, .browse-crumb")) {
        btn.addEventListener("click", () => loadBrowse(btn.dataset.path));
      }
    } catch (e) {
      msgBox.innerHTML = `<div class="message err">${escapeHtml(e.message)}</div>`;
    }
  }
  loadBrowse("");

  overlay.querySelector("#btnCancelLibrary").addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (evt) => { if (evt.target === overlay) overlay.remove(); });

  overlay.querySelector("#btnConfirmLibrary").addEventListener("click", async () => {
    const name = document.getElementById("libNameInput").value.trim();
    const relativePath = document.getElementById("libPathInput").value.trim();
    const msgBox = document.getElementById("libraryModalMessage");
    if (!name) {
      msgBox.innerHTML = `<div class="message err">Le nom est obligatoire.</div>`;
      return;
    }
    try {
      await api("/api/libraries", { method: "POST", body: JSON.stringify({ name, relativePath }) });
      overlay.remove();
      await renderLibraryList();
    } catch (e) {
      msgBox.innerHTML = `<div class="message err">Échec : ${escapeHtml(e.message)}</div>`;
    }
  });
}

// ── Matériel tab ──

function renderHardwareTabHtml() {
  return `
    <div class="section">
      <div class="section-title">Imprimantes <button class="btn btn-sm" id="btnAddPrinter">+ Ajouter</button></div>
      <div class="entity-list" id="printerList"></div>
    </div>
    <div class="section">
      <div class="section-title">Matériaux disponibles</div>
      <div class="entity-list" id="materialList"></div>
    </div>
    <div id="hardwareMessage"></div>
  `;
}

function printerRowHtml(printer) {
  return `
    <div class="entity-row" data-id="${printer.id}">
      <div style="flex:1">
        <div class="entity-name">${escapeHtml(printer.name)}</div>
        <div class="entity-meta">${Math.round(printer.buildX)}×${Math.round(printer.buildY)}×${Math.round(printer.buildZ)} mm · buse ${printer.nozzleDiameterMM.toFixed(1)} mm</div>
      </div>
      <button class="icon-btn btn-edit-printer" title="Modifier">✏️</button>
      <button class="icon-btn btn-delete-printer" title="Supprimer">🗑</button>
    </div>`;
}

function materialRowHtml(material) {
  return `
    <div class="entity-row" data-id="${material.id}">
      <div style="flex:1">
        <div class="entity-name">${escapeHtml(material.name)}</div>
        <div class="entity-meta">${material.densityGCM3.toFixed(2)} g/cm³</div>
      </div>
      <input class="price-input material-price" type="number" step="0.5" value="${material.pricePerKg.toFixed(2)}" />
      <span class="entity-meta">€/kg</span>
    </div>`;
}

async function renderPrinterAndMaterialLists() {
  document.getElementById("printerList").innerHTML =
    state.printers.map(printerRowHtml).join("") || `<div class="empty">Aucune imprimante</div>`;
  document.getElementById("materialList").innerHTML =
    state.materials.map(materialRowHtml).join("") || `<div class="empty">Aucun matériau</div>`;

  for (const row of document.querySelectorAll("#printerList .entity-row")) {
    const id = row.dataset.id;
    row.querySelector(".btn-edit-printer").addEventListener("click", () => openPrinterModal(state.printers.find((p) => p.id === id)));
    row.querySelector(".btn-delete-printer").addEventListener("click", () => deletePrinter(id));
  }
  for (const row of document.querySelectorAll("#materialList .entity-row")) {
    const id = row.dataset.id;
    row.querySelector(".material-price").addEventListener("change", (evt) => updateMaterialPrice(id, evt.target));
  }
}

function wireHardwareTab() {
  renderPrinterAndMaterialLists();
  document.getElementById("btnAddPrinter").addEventListener("click", () => openPrinterModal(null));
}

async function updateMaterialPrice(id, input) {
  const value = parseFloat(String(input.value).replace(",", "."));
  const msg = document.getElementById("hardwareMessage");
  if (!(value > 0)) {
    msg.innerHTML = `<div class="message err">Le prix doit être positif.</div>`;
    return;
  }
  try {
    await api(`/api/materials/${id}`, { method: "PATCH", body: JSON.stringify({ pricePerKg: value }) });
    await loadReferenceData();
    msg.innerHTML = `<div class="message ok">Prix mis à jour.</div>`;
  } catch (e) {
    msg.innerHTML = `<div class="message err">Échec : ${escapeHtml(e.message)}</div>`;
  }
}

async function deletePrinter(id) {
  if (!confirm("Supprimer cette imprimante ?")) return;
  const msg = document.getElementById("hardwareMessage");
  try {
    await api(`/api/printers/${id}`, { method: "DELETE" });
    await loadReferenceData();
    renderPrinterAndMaterialLists();
    msg.innerHTML = `<div class="message ok">Imprimante supprimée.</div>`;
  } catch (e) {
    msg.innerHTML = `<div class="message err">Échec : ${escapeHtml(e.message)}</div>`;
  }
}

// Add/edit printer modal — mirrors PrinterFormSheet in the macOS app.
function openPrinterModal(printer) {
  const isEdit = !!printer;
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal">
      <h2>${isEdit ? "Modifier l'imprimante" : "Nouvelle imprimante"}</h2>
      <form id="printerForm">
        <div class="form-grid">
          <div class="field" style="grid-column:1/-1"><label>Nom</label><input name="name" value="${escapeHtml(printer?.name ?? "Imprimante")}" required /></div>
          <div class="field"><label>X (mm)</label><input name="buildX" type="number" value="${printer?.buildX ?? 256}" required /></div>
          <div class="field"><label>Y (mm)</label><input name="buildY" type="number" value="${printer?.buildY ?? 256}" required /></div>
          <div class="field"><label>Z (mm)</label><input name="buildZ" type="number" value="${printer?.buildZ ?? 256}" required /></div>
          <div class="field"><label>Vitesse périmètres (mm/s)</label><input name="perimeterSpeedMMPS" type="number" value="${printer?.perimeterSpeedMMPS ?? 200}" required /></div>
          <div class="field"><label>Vitesse remplissage (mm/s)</label><input name="infillSpeedMMPS" type="number" value="${printer?.infillSpeedMMPS ?? 300}" required /></div>
          <div class="field"><label>Diamètre buse (mm)</label>
            <select name="nozzleDiameterMM">
              ${[0.2, 0.4, 0.6, 0.8].map((v) => `<option value="${v}" ${((printer?.nozzleDiameterMM ?? 0.4) === v) ? "selected" : ""}>${v.toFixed(1)} mm</option>`).join("")}
            </select>
          </div>
          <div class="field"><label>Supports (%)</label><input name="supportsPercent" type="number" value="${printer?.supportsPercent ?? 20}" /></div>
          <div class="field"><label>Purge (%)</label><input name="purgePercent" type="number" value="${printer?.purgePercent ?? 5}" /></div>
          <div class="field"><label>Efficacité vitesse (0–1)</label><input name="speedEfficiency" type="number" step="0.05" min="0.1" max="1" value="${printer?.speedEfficiency ?? 0.35}" /></div>
        </div>
        <div id="printerModalMessage"></div>
        <div class="modal-actions">
          <button type="button" class="btn btn-sm" id="btnCancelPrinter">Annuler</button>
          <button type="submit" class="btn btn-primary btn-sm">Enregistrer</button>
        </div>
      </form>
    </div>`;
  document.body.appendChild(overlay);

  overlay.querySelector("#btnCancelPrinter").addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (evt) => { if (evt.target === overlay) overlay.remove(); });

  overlay.querySelector("#printerForm").addEventListener("submit", async (evt) => {
    evt.preventDefault();
    const fd = new FormData(evt.target);
    const payload = {
      name: fd.get("name"),
      buildX: parseFloat(fd.get("buildX")),
      buildY: parseFloat(fd.get("buildY")),
      buildZ: parseFloat(fd.get("buildZ")),
      perimeterSpeedMMPS: parseFloat(fd.get("perimeterSpeedMMPS")),
      infillSpeedMMPS: parseFloat(fd.get("infillSpeedMMPS")),
      nozzleDiameterMM: parseFloat(fd.get("nozzleDiameterMM")),
      defaultLayerHeightMM: printer?.defaultLayerHeightMM ?? 0.2,
      supportsPercent: parseFloat(fd.get("supportsPercent")),
      purgePercent: parseFloat(fd.get("purgePercent")),
      speedEfficiency: parseFloat(fd.get("speedEfficiency")),
    };
    const msgBox = overlay.querySelector("#printerModalMessage");
    try {
      if (isEdit) {
        await api(`/api/printers/${printer.id}`, { method: "PATCH", body: JSON.stringify(payload) });
      } else {
        await api("/api/printers", { method: "POST", body: JSON.stringify(payload) });
      }
      await loadReferenceData();
      renderPrinterAndMaterialLists();
      overlay.remove();
    } catch (e) {
      msgBox.innerHTML = `<div class="message err">Échec : ${escapeHtml(e.message)}</div>`;
    }
  });
}

// ── Shopify tab ──

function renderShopifyTabHtml(overview) {
  return `
    <div class="section">
      <div class="section-title">Shopify</div>
      <form id="shopifyForm" class="form-grid">
        <div class="field"><label>Boutique</label><input name="storeDomain" placeholder="ma-boutique.myshopify.com" value="${escapeHtml(overview.shopifyStoreDomain)}" /></div>
        <div class="field"><label>Token d'accès admin</label><input name="accessToken" type="password" placeholder="token d'accès (read_products)" /></div>
      </form>
      <button class="btn btn-primary btn-sm" id="btnSaveShopify">Enregistrer</button>
      <button class="btn btn-sm" id="btnSyncShopify" ${overview.shopifyConfigured ? "" : "disabled"}>🔄 Synchroniser</button>
      <button class="btn btn-sm" id="btnDuplicateProduct" ${overview.shopifyConfigured ? "" : "disabled"}>🧬 Dupliquer un produit</button>
      <div class="setting-row" style="border:none">
        <span class="hint">
          ${overview.shopifyProductCount > 0 ? `${overview.shopifyProductCount} produits` : "Aucune synchronisation"}
          ${overview.shopifyLastSyncDate ? ` · ${formatDate(overview.shopifyLastSyncDate)}` : ""}
        </span>
      </div>
      ${overview.shopifySyncError ? `<div class="message err">${escapeHtml(overview.shopifySyncError)}</div>` : ""}
      <div id="shopifySettingsMessage"></div>
      <p class="hint" style="margin-top:12px">Shopify Admin → Paramètres → Apps → Développer des apps. Accordez les permissions read_products (lecture du catalogue) et write_products (nécessaire pour "Dupliquer un produit").</p>
      ${shopifyUnmatchedSectionHtml()}
    </div>
  `;
}

/// The real Shopify-side backlog: products live on the store but not yet
/// linked (explicitly or by a trustworthy name guess) to any project here.
function shopifyUnmatchedSectionHtml() {
  if (!state.shopifyProducts.length) return "";
  const unmatched = unmatchedShopifyProducts();
  if (!unmatched.length) return "";
  return `
    <div class="field" style="margin-top:16px">
      <label>Produits sans projet (${unmatched.length})</label>
      <div class="flat-file-list" style="max-height:260px; overflow-y:auto">
        ${unmatched.map(shopifyOrphanRowHtml).join("")}
      </div>
    </div>`;
}

function wireShopifyTab(overview) {
  // Prefill the token separately (kept out of the initial HTML for clarity —
  // it's still plaintext over the local API, same trust model as the app).
  api("/api/settings/shopify").then((s) => {
    document.querySelector('#shopifyForm [name="accessToken"]').value = s.accessToken;
  }).catch(() => {});

  document.getElementById("btnSaveShopify").addEventListener("click", async () => {
    const fd = new FormData(document.getElementById("shopifyForm"));
    const msg = document.getElementById("shopifySettingsMessage");
    try {
      await api("/api/settings/shopify", {
        method: "PUT",
        body: JSON.stringify({ storeDomain: fd.get("storeDomain"), accessToken: fd.get("accessToken") }),
      });
      msg.innerHTML = `<div class="message ok">Enregistré.</div>`;
      openSettings("shopify");
    } catch (e) {
      msg.innerHTML = `<div class="message err">Échec : ${escapeHtml(e.message)}</div>`;
    }
  });

  document.getElementById("btnSyncShopify").addEventListener("click", async () => {
    const msg = document.getElementById("shopifySettingsMessage");
    msg.innerHTML = `<div class="hint">Synchronisation…</div>`;
    try {
      await api("/api/shopify/sync", { method: "POST" });
      await onLibraryChanged();
      openSettings("shopify");
    } catch (e) {
      msg.innerHTML = `<div class="message err">Échec : ${escapeHtml(e.message)}</div>`;
    }
  });

  document.getElementById("btnDuplicateProduct").addEventListener("click", () => openDuplicateProductModal());
}

// Shopify's REST API returns tags as one comma-separated string, not an array
// (mirrors ShopifyProduct.tagList on the Swift side — that's a computed
// property there and never serialized, so it has to be redone here).
function shopifyTagList(product) {
  return (product.tags || "").split(",").map((t) => t.trim()).filter(Boolean);
}

/// "Dupliquer un produit" — creates a new Shopify product (as a draft) copying
/// description/vendor/type/tags/metafields/price from an existing one, so
/// producing e.g. "Casque Power Ranger Bleu" from "…Rouge" only needs a new
/// title instead of retyping everything.
/// Everything here is pre-filled from the chosen template purely client-side
/// (the data's already in state.shopifyProducts) and fully editable before
/// submit — e.g. a color-specific detail in the description needs changing
/// for the second helmet, not just its title. Whatever's on screen at submit
/// time is exactly what's sent; the server does no template lookup of its own.
///
/// `opts.onCreated(product)`, if given, runs right after the product is
/// created (e.g. the project detail's "Créer un produit à partir de…" button
/// uses it to link the new product to the current project) — the caller
/// decides what "success" means beyond the Shopify creation itself, this
/// modal only ever knows how to build the product. `opts.contextHint` is an
/// optional extra line explaining that side effect to the user.
function openDuplicateProductModal(opts = {}) {
  let variants = [{ title: "", price: "", sku: "" }]; // at least one row, even from scratch
  // Which of *this project's own* photos to attach — not the template's.
  // All checked by default; only rendered when a project context is given.
  const selectedImageIds = new Set((opts.projectImages || []).map((img) => img.id));

  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal">
      <h2>Dupliquer un produit Shopify</h2>
      <div class="field" style="margin-bottom:10px">
        <label>Produit modèle (pré-remplit les champs ci-dessous, éditables ensuite)</label>
        <select id="dupTemplateSelect">
          <option value="">Aucun (partir de zéro)</option>
          ${state.shopifyProducts.map((p) => `<option value="${p.id}">${escapeHtml(p.title)}</option>`).join("")}
        </select>
      </div>
      <div class="form-grid">
        <div class="field" style="grid-column:1/-1"><label>Titre</label><input id="dupTitleInput" placeholder="ex. Casque Power Ranger Bleu" /></div>
        <div class="field" style="grid-column:1/-1"><label>Description (HTML)</label><textarea id="dupBodyInput" rows="4"></textarea></div>
        <div class="field"><label>Type de produit</label><input id="dupTypeInput" /></div>
        <div class="field"><label>Marque</label><input id="dupVendorInput" /></div>
        <div class="field" style="grid-column:1/-1"><label>Tags (séparés par virgules)</label><input id="dupTagsInput" /></div>
      </div>
      <div class="form-grid">
        <div class="field" style="grid-column:1/-1">
          <label>Titre de la page (SEO — synchronisé avec le titre, modifiable)</label>
          <input id="dupSeoTitleInput" />
        </div>
        <div class="field" style="grid-column:1/-1">
          <label>Méta-description (SEO)</label>
          <textarea id="dupSeoDescriptionInput" rows="2"></textarea>
        </div>
      </div>
      <div class="chip-editor">
        <label>Variantes</label>
        <div id="dupVariantsList"></div>
        <button type="button" class="btn btn-sm" id="btnAddVariant" style="margin-top:6px">+ Variante</button>
      </div>
      <div class="chip-editor" id="dupCollectionsSection" style="display:none">
        <label>Collections</label>
        <div id="dupCollectionsList"></div>
        <p class="hint" style="margin:4px 0 0">Seulement les collections manuelles du modèle — les collections automatiques (règles) ne peuvent pas être assignées à la main.</p>
      </div>
      <div class="chip-editor" id="dupCategorySection" style="display:none">
        <label>Catégorie Shopify &amp; métachamps associés</label>
        <label class="dup-collection-item"><input type="checkbox" id="dupCategoryCheck" checked /> <span id="dupCategoryName"></span></label>
        <div id="dupCategoryMetafieldsList" style="margin-top:4px"></div>
        <p class="hint" style="margin:4px 0 0">C'est ce qui causait l'échec complet de la création de produit auparavant — chaque métachamp est maintenant appliqué séparément après coup, un échec ici n'empêche jamais la création du produit lui-même.</p>
      </div>
      <div class="field">
        <label><input type="checkbox" id="dupGoogleCustomProductInput" /> Google : Custom product</label>
      </div>
      ${opts.projectImages && opts.projectImages.length ? `
        <div class="chip-editor">
          <label>📷 Photos — celles du projet actuel (remplacent celles du produit modèle)</label>
          <div class="dup-photos-grid" id="dupPhotosGrid"></div>
        </div>` : ""}
      <p class="hint" style="margin-top:10px">Créé comme brouillon sur Shopify — à relire et publier depuis l'admin Shopify une fois prêt.</p>
      ${opts.contextHint ? `<p class="hint">${escapeHtml(opts.contextHint)}</p>` : ""}
      <div id="dupModalMessage"></div>
      <div class="modal-actions">
        <button type="button" class="btn btn-sm" id="btnCancelDup">Annuler</button>
        <button type="button" class="btn btn-primary btn-sm" id="btnConfirmDup">Créer (brouillon)</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const templateSelect = overlay.querySelector("#dupTemplateSelect");
  const titleInput = overlay.querySelector("#dupTitleInput");
  const bodyInput = overlay.querySelector("#dupBodyInput");
  const typeInput = overlay.querySelector("#dupTypeInput");
  const vendorInput = overlay.querySelector("#dupVendorInput");
  const tagsInput = overlay.querySelector("#dupTagsInput");
  const seoTitleInput = overlay.querySelector("#dupSeoTitleInput");
  const seoDescriptionInput = overlay.querySelector("#dupSeoDescriptionInput");
  const googleCustomProductInput = overlay.querySelector("#dupGoogleCustomProductInput");
  const variantsList = overlay.querySelector("#dupVariantsList");
  const photosGrid = overlay.querySelector("#dupPhotosGrid");

  // Always defaults to checked — "Custom product" should be true on every
  // product this tool creates, not just copied from whatever the template had.
  googleCustomProductInput.checked = true;

  // "Titre de la page" (SEO) is usually just the product title — mirror it
  // live as the title changes, but stop overwriting the moment the user
  // types into the SEO field themselves (same "smart default" idea as e.g.
  // a slug field following a title until manually overridden).
  let seoTitleTouched = false;
  seoTitleInput.addEventListener("input", () => { seoTitleTouched = true; });
  titleInput.addEventListener("input", () => {
    if (!seoTitleTouched) seoTitleInput.value = titleInput.value;
  });

  function renderVariants() {
    variantsList.innerHTML = variants.map((v, i) => `
        <div class="dup-variant-row" data-index="${i}">
          <input class="dup-variant-title" data-index="${i}" placeholder="Nom (optionnel)" value="${escapeHtml(v.title)}" />
          <input class="dup-variant-price" data-index="${i}" type="number" step="0.01" min="0" placeholder="Prix €" value="${escapeHtml(v.price)}" />
          <input class="dup-variant-sku" data-index="${i}" placeholder="SKU" value="${escapeHtml(v.sku)}" />
          ${variants.length > 1 ? `<button type="button" class="icon-btn dup-variant-remove" data-index="${i}" title="Retirer">✕</button>` : ""}
        </div>`).join("");
    variantsList.querySelectorAll(".dup-variant-title").forEach((inp) => {
      inp.addEventListener("input", () => { variants[Number(inp.dataset.index)].title = inp.value; });
    });
    variantsList.querySelectorAll(".dup-variant-price").forEach((inp) => {
      inp.addEventListener("input", () => { variants[Number(inp.dataset.index)].price = inp.value; });
    });
    variantsList.querySelectorAll(".dup-variant-sku").forEach((inp) => {
      inp.addEventListener("input", () => { variants[Number(inp.dataset.index)].sku = inp.value; });
    });
    variantsList.querySelectorAll(".dup-variant-remove").forEach((btn) => {
      btn.addEventListener("click", () => {
        variants.splice(Number(btn.dataset.index), 1);
        renderVariants();
      });
    });
  }
  renderVariants();
  overlay.querySelector("#btnAddVariant").addEventListener("click", () => {
    variants.push({ title: "", price: "", sku: "" });
    renderVariants();
  });

  function renderPhotos() {
    if (!photosGrid) return;
    photosGrid.innerHTML = opts.projectImages.map((img) => `
        <label class="dup-photo-item ${selectedImageIds.has(img.id) ? "selected" : ""}">
          <input type="checkbox" data-image-id="${img.id}" ${selectedImageIds.has(img.id) ? "checked" : ""} />
          <img src="${img.url}" alt="" />
        </label>`).join("");
    photosGrid.querySelectorAll("input[type=checkbox]").forEach((cb) => {
      cb.addEventListener("change", () => {
        if (cb.checked) selectedImageIds.add(cb.dataset.imageId);
        else selectedImageIds.delete(cb.dataset.imageId);
        cb.closest(".dup-photo-item").classList.toggle("selected", cb.checked);
      });
    });
  }
  renderPhotos();

  const collectionsSection = overlay.querySelector("#dupCollectionsSection");
  const collectionsList = overlay.querySelector("#dupCollectionsList");
  function renderCollections(collections) {
    if (!collections || collections.length === 0) {
      collectionsSection.style.display = "none";
      collectionsList.innerHTML = "";
      return;
    }
    collectionsSection.style.display = "";
    collectionsList.innerHTML = collections.map((c) => `
        <label class="dup-collection-item">
          <input type="checkbox" data-collection-id="${c.id}" data-collection-title="${escapeHtml(c.title)}" checked />
          ${escapeHtml(c.title)}
        </label>`).join("");
  }

  // Friendly labels for the two fields the dashboard actually cares about —
  // anything else found in the reserved "shopify" namespace still shows up
  // (under its raw key), just not specially named.
  const CATEGORY_METAFIELD_LABELS = { "target-gender": "Sexe cible", "age-group": "Tranche d'âge" };
  const categorySection = overlay.querySelector("#dupCategorySection");
  const categoryCheck = overlay.querySelector("#dupCategoryCheck");
  const categoryNameEl = overlay.querySelector("#dupCategoryName");
  const categoryMetafieldsList = overlay.querySelector("#dupCategoryMetafieldsList");
  function renderCategory(product) {
    const category = product?.category || null;
    const shopifyMetafields = (product?.metafields || []).filter((m) => m.namespace === "shopify");
    if (!category && shopifyMetafields.length === 0) {
      categorySection.style.display = "none";
      categoryMetafieldsList.innerHTML = "";
      return;
    }
    categorySection.style.display = "";
    categoryCheck.checked = Boolean(category);
    categoryCheck.disabled = !category;
    categoryCheck.dataset.categoryId = category ? category.id : "";
    categoryNameEl.textContent = category ? category.name : "(le modèle n'a pas de catégorie Shopify assignée)";
    categoryMetafieldsList.innerHTML = shopifyMetafields.map((m) => `
        <label class="dup-collection-item">
          <input type="checkbox" data-mf-namespace="${escapeHtml(m.namespace)}" data-mf-key="${escapeHtml(m.key)}" data-mf-value="${escapeHtml(m.value)}" data-mf-type="${escapeHtml(m.type)}" checked />
          ${escapeHtml(CATEGORY_METAFIELD_LABELS[m.key] || m.key)} : ${escapeHtml(m.value)}
        </label>`).join("");
  }

  templateSelect.addEventListener("change", () => {
    const product = state.shopifyProducts.find((p) => String(p.id) === templateSelect.value);
    titleInput.value = product ? product.title : "";
    bodyInput.value = product?.bodyHtml || "";
    typeInput.value = product?.productType || "";
    vendorInput.value = product?.vendor || "";
    tagsInput.value = product ? shopifyTagList(product).join(", ") : "";
    // SEO title: reset to "follow the title" on every template switch — the
    // meta-description below is the one field actually worth pulling from
    // the template, since unlike the title it isn't just retyped anyway.
    seoTitleTouched = false;
    seoTitleInput.value = titleInput.value;
    seoDescriptionInput.value = product?.metafields?.find((m) => m.namespace === "global" && m.key === "description_tag")?.value || "";
    // SKU deliberately left blank, unlike title/price — it's meant to
    // uniquely identify one specific physical variant, so carrying the
    // template's SKU over verbatim just creates a duplicate on the new
    // product (and Shopify stores with duplicate-SKU prevention enabled
    // reject the whole product creation over it). Left for the user to
    // fill in themselves if this variant needs one.
    variants = product?.variants?.length
      ? product.variants.map((v) => ({ title: v.title || "", price: v.price || "", sku: "" }))
      : [{ title: "", price: "", sku: "" }];
    renderVariants();
    renderCollections(product?.collections || []);
    renderCategory(product);
    // Google "Custom product" and photos deliberately untouched here: the
    // former always defaults to true regardless of template (see above),
    // the latter keeps coming from the current project, never the template.
    //
    // Category-scoped metafields (Sexe cible/Tranche d'âge, namespace
    // "shopify") used to be bundled into the same request as the product's
    // *initial* creation — since they're only valid once a Category is
    // assigned, and this tool couldn't assign one (REST doesn't expose it at
    // all), Shopify rejected the *entire* product creation over it with a
    // cryptic "Owner subtype does not match the metafield definition's
    // constraints". Now handled by `renderCategory` above instead: Category
    // assignment and its metafields go through GraphQL as separate follow-up
    // calls after the product already exists, so a failure there costs at
    // most the category/metafields — never the product itself.
  });

  overlay.querySelector("#btnCancelDup").addEventListener("click", () => overlay.remove());
  overlay.addEventListener("click", (evt) => { if (evt.target === overlay) overlay.remove(); });

  overlay.querySelector("#btnConfirmDup").addEventListener("click", async () => {
    const title = titleInput.value.trim();
    const msgBox = overlay.querySelector("#dupModalMessage");
    if (!title) { msgBox.innerHTML = `<div class="message err">Le titre est obligatoire.</div>`; return; }
    try {
      const product = await api("/api/shopify/products", {
        method: "POST",
        body: JSON.stringify({
          title,
          bodyHtml: bodyInput.value.trim() || null,
          productType: typeInput.value.trim() || null,
          vendor: vendorInput.value.trim() || null,
          tags: tagsInput.value.trim() || null,
          variants: variants
            .filter((v) => v.price.trim() !== "")
            .map((v) => ({ price: v.price.trim(), title: v.title.trim() || null, sku: v.sku.trim() || null })),
          metafields: [
            ...(seoTitleInput.value.trim() ? [{ namespace: "global", key: "title_tag", value: seoTitleInput.value.trim(), type: "single_line_text_field" }] : []),
            ...(seoDescriptionInput.value.trim() ? [{ namespace: "global", key: "description_tag", value: seoDescriptionInput.value.trim(), type: "multi_line_text_field" }] : []),
            // Shopify's long-standing "Google Shopping" metafield set (predates
            // the newer Category system, so — unlike Couleur/Tissu/etc — it
            // isn't scoped to a Category and is safe to set on any product.
            { namespace: "google-shopping", key: "custom_product", value: googleCustomProductInput.checked ? "true" : "false", type: "boolean" },
          ],
          imageFileIds: opts.projectImages ? [...selectedImageIds] : undefined,
          collections: Array.from(collectionsList.querySelectorAll("input:checked")).map((cb) => ({
            id: Number(cb.dataset.collectionId),
            title: cb.dataset.collectionTitle,
          })),
          category: (categoryCheck.checked && categoryCheck.dataset.categoryId)
            ? { id: categoryCheck.dataset.categoryId, name: categoryNameEl.textContent }
            : undefined,
          categoryMetafields: Array.from(categoryMetafieldsList.querySelectorAll("input:checked")).map((cb) => ({
            namespace: cb.dataset.mfNamespace,
            key: cb.dataset.mfKey,
            value: cb.dataset.mfValue,
            type: cb.dataset.mfType,
          })),
        }),
      });
      overlay.remove();
      if (opts.onCreated) {
        try { await opts.onCreated(product); }
        catch (e) { alert(`Produit créé, mais échec de l'association : ${e.message}`); }
      }
      await onLibraryChanged();
      if (!opts.onCreated) goSettings("shopify");
    } catch (e) {
      msgBox.innerHTML = `<div class="message err">Échec : ${escapeHtml(e.message)}</div>`;
    }
  });
}

// ── À propos tab ──

// ── Compte tab ──

function renderAccountTabHtml() {
  return `
    <div class="section">
      <div class="section-title">Mot de passe</div>
      <div class="form-grid">
        <div class="field" style="grid-column:1/-1"><label>Mot de passe actuel</label><input type="password" id="acctCurrentPassword" autocomplete="current-password" /></div>
        <div class="field" style="grid-column:1/-1"><label>Nouveau mot de passe (8 caractères minimum)</label><input type="password" id="acctNewPassword" autocomplete="new-password" /></div>
      </div>
      <button class="btn btn-primary btn-sm" id="btnChangePassword" style="margin-top:8px">Changer le mot de passe</button>
      <div id="acctPasswordMessage"></div>
    </div>
    <div class="section">
      <div class="section-title">Clé d'API</div>
      <p class="hint">Pour connecter d'autres services (relais ForgeCore, app native…) sans mot de passe — à envoyer dans l'en-tête <code>X-API-Key</code>.</p>
      <div class="setting-row">
        <div><div class="label">Clé actuelle</div></div>
        <span class="value" id="acctApiKeyValue">Chargement…</span>
      </div>
      <div style="display:flex; gap:8px">
        <button class="btn btn-sm" id="btnCopyApiKey">Copier</button>
        <button class="btn btn-sm" id="btnRegenerateApiKey">Régénérer</button>
      </div>
      <div id="acctApiKeyMessage"></div>
    </div>
    <div class="section">
      <button class="btn btn-sm" id="btnLogout">Se déconnecter</button>
    </div>
  `;
}

function wireAccountTab() {
  const currentPasswordInput = document.getElementById("acctCurrentPassword");
  const newPasswordInput = document.getElementById("acctNewPassword");
  const passwordMessage = document.getElementById("acctPasswordMessage");
  document.getElementById("btnChangePassword").addEventListener("click", async () => {
    passwordMessage.innerHTML = "";
    try {
      await api("/api/auth/change-password", {
        method: "POST",
        body: JSON.stringify({ currentPassword: currentPasswordInput.value, newPassword: newPasswordInput.value }),
      });
      currentPasswordInput.value = "";
      newPasswordInput.value = "";
      passwordMessage.innerHTML = `<div class="message ok">Mot de passe changé.</div>`;
    } catch (e) {
      passwordMessage.innerHTML = `<div class="message err">${escapeHtml(e.message)}</div>`;
    }
  });

  const apiKeyValue = document.getElementById("acctApiKeyValue");
  const apiKeyMessage = document.getElementById("acctApiKeyMessage");
  api("/api/auth/api-key").then((res) => {
    apiKeyValue.textContent = res.apiKey;
  }).catch((e) => {
    apiKeyValue.textContent = "—";
    apiKeyMessage.innerHTML = `<div class="message err">${escapeHtml(e.message)}</div>`;
  });

  document.getElementById("btnCopyApiKey").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(apiKeyValue.textContent);
      apiKeyMessage.innerHTML = `<div class="message ok">Copiée dans le presse-papiers.</div>`;
    } catch (_) {
      apiKeyMessage.innerHTML = `<div class="message err">Impossible de copier automatiquement — sélectionne la clé manuellement.</div>`;
    }
  });
  document.getElementById("btnRegenerateApiKey").addEventListener("click", async () => {
    if (!confirm("Régénérer la clé d'API ? Tous les services qui utilisent l'ancienne clé cesseront de fonctionner tant qu'ils n'auront pas la nouvelle.")) return;
    try {
      const res = await api("/api/auth/api-key/regenerate", { method: "POST" });
      apiKeyValue.textContent = res.apiKey;
      apiKeyMessage.innerHTML = `<div class="message ok">Nouvelle clé générée.</div>`;
    } catch (e) {
      apiKeyMessage.innerHTML = `<div class="message err">${escapeHtml(e.message)}</div>`;
    }
  });
  document.getElementById("btnLogout").addEventListener("click", async () => {
    await api("/api/auth/logout", { method: "POST" });
    location.reload();
  });
}

function renderAboutTabHtml(overview) {
  return `
    <div class="section">
      <div class="setting-row"><div class="label">PrintPlex Server</div><span class="value">v${escapeHtml(overview.serverVersion)}</span></div>
      <div class="setting-row"><div class="label">Répertoire média</div><span class="value">${escapeHtml(overview.mediaPath)}</span></div>
    </div>
  `;
}

// ───────────────────────── Auth ─────────────────────────

/// A full-page login (or, on first boot, account-creation) form — blocks
/// everything else since `AuthMiddleware` rejects every `/api/*` call until
/// this succeeds. Reuses the existing `.modal-overlay`/`.modal` styling.
function showAuthOverlay(setupRequired, onSuccess) {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal">
      <h2>${setupRequired ? "🔐 Créer le compte administrateur" : "🔐 Connexion"}</h2>
      ${setupRequired ? `<p class="hint" style="margin-bottom:10px">Premier démarrage — choisis un identifiant et un mot de passe pour protéger ce serveur.</p>` : ""}
      <div class="field" style="margin-bottom:10px">
        <label>Identifiant</label>
        <input id="authUsername" autocomplete="username" />
      </div>
      <div class="field" style="margin-bottom:10px">
        <label>Mot de passe${setupRequired ? " (8 caractères minimum)" : ""}</label>
        <input id="authPassword" type="password" autocomplete="${setupRequired ? "new-password" : "current-password"}" />
      </div>
      <div id="authMessage"></div>
      <div class="modal-actions">
        <button type="button" class="btn btn-primary" id="btnAuthSubmit">${setupRequired ? "Créer le compte" : "Se connecter"}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const userInput = overlay.querySelector("#authUsername");
  const passInput = overlay.querySelector("#authPassword");
  const message = overlay.querySelector("#authMessage");
  const submitBtn = overlay.querySelector("#btnAuthSubmit");

  async function submit() {
    const username = userInput.value.trim();
    const password = passInput.value;
    if (!username || !password) {
      message.innerHTML = `<div class="message err">Identifiant et mot de passe requis.</div>`;
      return;
    }
    submitBtn.disabled = true;
    message.innerHTML = "";
    try {
      await api(setupRequired ? "/api/auth/setup" : "/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ username, password }),
      });
      overlay.remove();
      onSuccess();
    } catch (e) {
      message.innerHTML = `<div class="message err">${escapeHtml(e.message)}</div>`;
      submitBtn.disabled = false;
    }
  }

  submitBtn.addEventListener("click", submit);
  passInput.addEventListener("keydown", (evt) => { if (evt.key === "Enter") submit(); });
  userInput.addEventListener("keydown", (evt) => { if (evt.key === "Enter") passInput.focus(); });
  userInput.focus();
}

let sessionExpiredHandled = false;
function handleSessionExpired() {
  if (sessionExpiredHandled) return;
  sessionExpiredHandled = true;
  // Simplest safe recovery: re-prompt, then reload rather than trying to
  // resume whatever half-finished render triggered the 401.
  showAuthOverlay(false, () => location.reload());
}

// ───────────────────────── Boot ─────────────────────────

async function boot() {
  document.getElementById("btnScan").addEventListener("click", triggerScan);
  document.getElementById("btnSettings").addEventListener("click", () => { closeMobileSidebar(); goSettings(); });
  document.getElementById("btnMobileMenu").addEventListener("click", toggleMobileSidebar);
  document.getElementById("sidebarBackdrop").addEventListener("click", closeMobileSidebar);
  document.getElementById("searchInput").addEventListener("input", (evt) => {
    state.searchText = evt.target.value;
    if (state.view === "grid") {
      renderGrid();
      history.replaceState(null, "", gridHashFromState()); // typing shouldn't create a history entry per keystroke
      lastRenderedHash = location.hash;
    }
  });
  wireSidebarEvents();

  connectScanEvents();
  await Promise.all([loadLibrary(), loadReferenceData()]);
  await refreshStatus();
  renderSidebar();
  window.addEventListener("hashchange", applyRoute);
  await applyRoute();
  setInterval(async () => {
    const status = await refreshStatus();
    if (status && !status.isScanning && status.projectCount !== state.projects.length) scheduleSoftRefresh();
  }, 10000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") scheduleSoftRefresh();
  });
}

async function bootWithAuth() {
  const status = await api("/api/auth/status");
  if (status.authenticated) {
    await boot();
  } else {
    showAuthOverlay(status.setupRequired, () => boot().catch((e) => console.error("Boot failed", e)));
  }
}

bootWithAuth().catch((e) => console.error("Boot failed", e));
