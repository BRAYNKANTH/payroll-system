// App shell: auth gate, router, sidebar/topbar layout and shared state.
import { get, post, setUnauthorizedHandler } from "./api.js";
import { $, $$, esc, icon, initials, monthName, toast, announce, confirmDialog, ensureLive } from "./ui.js";
import { mountSearch } from "./search.js";
import { swipeTabs } from "./phone.js";
import { fxEnhance } from "./fx.js"; // also switches the page animations on or off for this device

const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

export const state = {
  routeHub: "", // set while a hub workspace (/hubs/J1/...) is open
  user: null,
  period: store.get("pr.period") || new Date().toISOString().slice(0, 7),
  hub: "", // the hub filter always starts on "All hubs"; it is not remembered between sign-ins, so nobody is left looking at one hub without knowing
  hubs: [],
  settings: {},
  pending: 0,
};
// perm may be a list: any one of them is enough.
export const can = (perm) => [].concat(perm).some((p) => !!state.user?.permissions?.includes(p));
// The hub the pages work on: a coacher's own hub, else the hub whose workspace is open, else the hub filter.
export const scopeHub = () => state.user?.hub || state.routeHub || state.hub || "";

const NAV = [
  { group: "Overview" },
  { path: "/", label: "Dashboard", icon: "dashboard", page: "dashboard", perm: "read" },
  { path: "/team", label: "Team sales", icon: "chart", page: "team", perm: "read_team", roles: ["manager"] },
  { path: "/help", label: "How do I…? (Help)", icon: "info", page: "help", perm: ["read", "read_team"] },
  { group: "Data entry" },
  { path: "/weekly", label: "Weekly sheet", icon: "calendar", page: "weekly", perm: "read" },
  { path: "/daily", label: "Daily sheet", icon: "sheet", page: "daily", perm: "read" },
  { path: "/live", label: "Live sales", icon: "trend", page: "live", perm: ["read", "read_team"] },
  { path: "/handovers", label: "Cash handover", icon: "wallet", page: "handover", perm: "read" },
  { path: "/cashbook", label: "Cash book", icon: "wallet", page: "cashbook", perm: "read" },
  { group: "Stock" },
  { path: "/products", label: "Products & office stock", icon: "box", page: "products", perm: "manage_products" },
  { path: "/hub-stock", label: "Send stock to hubs", icon: "warehouse", page: "hubsupply", perm: "manage_products" },
  { path: "/stock-overview", label: "Hub stock", icon: "warehouse", page: "stockview", perm: "stock", hubOnly: true },
  { path: "/morning", label: "Give & collect stock", icon: "box", page: "morning", perm: "stock" },
  { path: "/damaged", label: "Damaged stock", icon: "box", page: "damaged", perm: "read" },
  { path: "/week-stock", label: "Weekly stock check", icon: "warehouse", page: "weekstock", perm: "read" },
  { path: "/branch-stock", label: "Monthly hub count", icon: "store", page: "hubstock", perm: "read" },
  { path: "/stock", label: "Monthly seller count", icon: "box", page: "stock", perm: "read" },
  { group: "Payroll" },
  { path: "/payroll", label: "Payroll run", icon: "play", page: "payroll", perm: "view_pay" },
  { path: "/payslips", label: "Payslips", icon: "file", page: "payslips", perm: "view_pay" },
  { group: "People" },
  { path: "/employees", label: "Employees", icon: "users", page: "employees", perm: "read" },
  { path: "/hubs", label: "Hubs", icon: "store", page: "hubs", perm: "read" },
  { group: "Insights" },
  { path: "/reports", label: "Reports", icon: "chart", page: "reports", perm: "read" },
  { path: "/audit", label: "Audit trail", icon: "history", page: "audit", perm: "read" },
  { group: "Shop", perm: "manage_orders" },
  { path: "/orders", label: "Shop orders", icon: "bag", page: "orders", perm: "manage_orders", ordersBadge: true },
  { path: "/shop-products", label: "Shop products", icon: "box", page: "shopitems", perm: "manage_orders" },
  { path: "/shop", label: "View the shop", icon: "eye", external: true, perm: "manage_orders" }, // opens the public shop in a new tab, as a customer sees it
  { group: "My account", perm: "self" },
  { path: "/me", label: "My page", icon: "users", page: "portal", perm: "self" },
  { group: "Administration", perm: "manage_users" },
  { path: "/users", label: "Users & roles", icon: "key", page: "users", perm: "manage_users" },
  { path: "/settings", label: "Settings", icon: "settings", page: "settings", perm: "settings" },
];
const EXTRA_ROUTES = [
  { re: /^\/employees\/([\w.-]+)$/, page: "employee", nav: "/employees" },
  { re: /^\/account$/, page: "account", nav: null },
  { re: /^\/help$/, page: "help", nav: null },
  { re: /^\/me\/payslips\/(\d{4}-\d{2})$/, page: "payslip", nav: null, perm: "self" },
];
// A staff-portal login (a distributor or supervisor) gets one page about themselves and nothing else.
export const isStaff = () => state.user?.role === "staff";
// A seller, supervisor, manager or promoting manager never needs to look people up, so their top bar has no search.
const noSearch = () => isStaff() || (!can("read") && can("read_team"));
// ---------------------------------------------------------------- hub-first navigation
// The company menu is short and depends on who signed in. Opening a hub opens that hub's workspace: five sections, each with its own pages,
// all showing that hub only. Pages that already existed are reused: the hub is fixed by the address (see scopeHub).
const WS_TABS = [
  { key: "overview", label: "Overview", page: "hub", perm: "read" },
  { key: "people", label: "People", page: "employees", perm: "read" },
  { key: "sales", label: "Sales", subs: [["", "Live sales", "live"], ["daily", "Daily sheet", "daily"], ["handover", "Cash handover", "handover"], ["cashbook", "Cash book", "cashbook"], ["bill", "Enter a bill", "bill"]] },
  { key: "stock", label: "Stock", subs: [["", "Hub stock", "stockview"], ["give", "Give & collect", "morning"], ["damaged", "Damaged", "damaged"], ["week", "Weekly check", "weekstock"], ["sheet", "Monthly hub count", "hubstock"], ["count", "Monthly seller count", "stock"]] },
  { key: "money", label: "Money", subs: [["", "Weekly sheet", "weekly"]] }, // a person's own take-outs (advances, personal minus) are recorded on the daily sheet inside the hub
];
const SECTIONS = {
  payroll: { label: "Payroll", tabs: [["/payroll", "Payroll run"], ["/payslips", "Payslips"]] },
  setup: { label: "Setup", tabs: [["/users", "Users & roles"], ["/settings", "Settings"], ["/audit", "Audit trail"]] },
};
const WS_RE = /^\/hubs\/([\w-]+)(?:\/(people|sales|stock|money))?(?:\/([\w-]+))?$/;
const permOfPage = (page) => NAV.find((n) => n.page === page)?.perm;
const permOfPath = (path) => NAV.find((n) => n.path === path)?.perm;
const sectionOf = (path) => Object.entries(SECTIONS).find(([, sec]) => sec.tabs.some(([p]) => p === path))?.[0] || null;
const hubEntry = () => (state.user?.hub ? `/hubs/${state.user.hub}` : "/hubs");

// Anyone linked to an employee who can sell (a distributor, supervisor, manager or promoting manager, a coacher included) has the till: Sell.
const SELLING = ["distributor", "supervisor", "manager", "promoting_manager"];
export const canSell = () => !!state.user?.employee_id && SELLING.includes(state.user.staff_level);

// What the side menu shows for this person.
function menuItems() {
  const u = state.user, out = [];
  if (!u) return out; // before anyone has signed in
  const add = (path, label, ic, extra = {}) => out.push({ path, label, icon: ic, ...extra });
  if (isStaff()) { add("/me", "Sell", "bag"); return out; } // a seller or supervisor: the till (Sell, Sales, Hand over) and nothing else
  if (can("read") && !u.hub) { // the admin: every page is in the menu, in groups
    const ok = (perm) => !perm || (Array.isArray(perm) ? perm.some((x) => can(x)) : can(perm));
    let heading = null;
    for (const n of NAV) {
      if (n.group) { heading = n.group; continue; }
      if (n.roles || n.path === "/team" || !ok(n.perm) || (n.path === "/me" && !u.employee_id)) continue;
      if (n.path === "/morning" || n.hubOnly) continue; // the admin sees the hubs' stock on Stock to hubs; the coachers give it out
      out.push({ path: n.path, label: n.path === "/" ? "Home" : n.label, icon: n.icon, ...(n.badge ? { badge: true } : {}), ...(n.ordersBadge ? { ordersBadge: true } : {}), ...(n.external ? { external: true } : {}), ...(heading ? { heading } : {}) });
      heading = null;
    }
    return out;
  }
  if (can("read")) { // a coacher
    if (canSell()) add("/me", "Sell", "bag"); // a coacher who can sell has the till first
    add("/", "Home", "dashboard");
    add(hubEntry(), "My hub", "store");
    if (can("stock")) add("/stock-overview", "Stock", "warehouse");
    add("/reports", "Reports", "chart");
  } else if (can("read_team")) { // a manager
    add("/me", "Sell", "bag");
    add("/team", "Team sales", "chart", { short: "Team" });
    if (can("stock")) { add("/stock-overview", "Hub stock", "warehouse", { short: "Stock" }); add("/morning", "Give & collect stock", "box", { short: "Give" }); }
  }
  if (u.employee_id && (can("read") || !can("read_team")) && !(can("read") && canSell())) add("/me", "My page", "user");
  return out;
}
// Which side-menu item lights up for a page.
function navFor(path) {
  const inMenu = menuItems().map((m) => m.path);
  if (inMenu.includes(path) && !state.user?.hub && !isStaff() && can("read")) return path;
  const sec = sectionOf(path);
  const want = sec === "payroll" ? ["/payroll"] : sec === "setup" ? ["/users"]
    : path.startsWith("/hubs") ? [hubEntry()] : path.startsWith("/employees") ? ["/employees", hubEntry()] : [path, hubEntry(), "/hubs", "/"];
  return want.find((x) => inMenu.includes(x)) || null;
}
const roleText = (r) => ({ staff: "Staff portal", coacher: "Coacher", manager: "Manager" }[r] || r);

const pageCache = {};
async function loadPage(name) {
  if (!pageCache[name]) pageCache[name] = (await import(`./pages/${name}.js`)).default;
  return pageCache[name];
}

// ---------------------------------------------------------------- unsaved-changes guard
// Sheet pages register a function returning how many rows have unsaved edits.
let dirtyCheck = null;
export const setDirtyCheck = (fn) => (dirtyCheck = fn);
const dirtyCount = () => { try { return dirtyCheck ? Number(dirtyCheck()) || 0 : 0; } catch { return 0; } };
async function confirmLeave() {
  const n = dirtyCount();
  if (!n) return true;
  const ok = await confirmDialog({
    title: "Leave without saving?",
    message: `${n} row${n > 1 ? "s have" : " has"} unsaved changes on this page. They will be lost if you leave now.`,
    confirmText: "Discard changes", danger: true,
  });
  if (ok) dirtyCheck = null;
  return !!ok;
}
window.addEventListener("beforeunload", (e) => { if (dirtyCount()) { e.preventDefault(); e.returnValue = ""; } });

// Which way the last move went, so the new page slides in from the right (forward) or the left (back). Used once, by the next render.
let navDir = "";
export async function navigate(path, replace = false) {
  if (!(await confirmLeave())) return;
  if (location.pathname === path && !replace) return render({ moveFocus: true });
  history[replace ? "replaceState" : "pushState"]({}, "", path);
  navDir = replace ? "" : "fwd";
  render({ moveFocus: true });
}

function resolve(pathname) {
  if (pathname === "/" && !can("read") && can("read_team")) return { page: "portal", nav: "/me", params: [], perm: "self" }; // a manager lands on the till
  const w = WS_RE.exec(pathname);
  if (w) { // a hub workspace: /hubs/J1, /hubs/J1/people, /hubs/J1/sales/daily ...
    const [, hub, tab = "overview", sub = ""] = w;
    const spec = WS_TABS.find((t) => t.key === tab);
    const hit = spec.subs ? spec.subs.find((x) => x[0] === sub) : (sub ? null : ["", spec.label, spec.page]);
    if (!hit) return { page: null, nav: null, params: [] };
    const page = spec.subs ? hit[2] : spec.page;
    return { page, nav: navFor(pathname), params: tab === "overview" ? [hub] : [], perm: spec.perm || permOfPage(page), ws: { hub, tab, sub, label: spec.label, subLabel: hit[1] } };
  }
  const n = NAV.find((x) => x.path === pathname && x.page);
  if (n) return { page: n.page, nav: navFor(pathname), params: [], perm: n.perm };
  for (const r of EXTRA_ROUTES) {
    const m = r.re.exec(pathname);
    if (m) return { page: r.page, nav: r.nav === null ? null : navFor(pathname), params: m.slice(1), perm: r.perm };
  }
  return { page: null, nav: null, params: [] };
}

// ---------------------------------------------------------------- layout

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const isMobile = () => matchMedia("(max-width: 860px)").matches;

function periodPicker() {
  const [y, m] = state.period.split("-").map(Number);
  const now = new Date().getFullYear();
  const years = [];
  for (let yy = Math.min(y, now - 3); yy <= Math.max(y, now + 1); yy++) years.push(yy);
  return `<div class="period-picker" role="group" aria-label="Pay period">
    <button type="button" id="prev-period" aria-label="Previous month">${icon("left")}</button>
    <select id="period-month" aria-label="Month">${MONTHS.map((n, i) => `<option value="${i + 1}" ${i + 1 === m ? "selected" : ""}>${isMobile() ? n.slice(0, 3) : n}</option>`).join("")}</select>
    <span class="sep"></span>
    <select id="period-year" aria-label="Year">${years.map((yy) => `<option ${yy === y ? "selected" : ""}>${yy}</option>`).join("")}</select>
    <button type="button" id="next-period" aria-label="Next month">${icon("right")}</button>
  </div>`;
}

// The five things people open most, as a bar at the bottom of a phone. "More" opens the full menu.
function bottomNav() {
  const all = menuItems();
  let four = !state.user?.hub && can("read") ? ["/", "/live", "/employees", "/payroll"].map((p) => all.find((m) => m.path === p)).filter(Boolean) : all.slice(0, 4);
  // Whoever can sell has Sell as the first of the four tabs (the admin gives up People, which stays in More).
  if (canSell() && can("read") && !four.some((m) => m.path === "/me")) {
    const till = all.find((m) => m.path === "/me") || { path: "/me", label: "Sell", icon: "bag" };
    four = [{ ...till, label: "Sell", icon: "bag" }, ...four.filter((m) => m.path !== "/employees")].slice(0, 4);
  }
  const items = four.map((m) => [m.path, ({ "/live": "Sales", "/employees": "People" })[m.path] || m.short || m.label, m.icon]);
  return `<nav class="bottom-nav" id="bnav" aria-label="Main">${items.map(([path, label, ic]) =>
    `<a href="${path}" data-link data-nav="${path}">${icon(ic)}<span>${label}</span></a>`).join("")}
    <button type="button" id="bnav-more" aria-controls="sidebar" aria-haspopup="true">${icon("menu")}<span>More</span><span class="dot" id="more-dot" hidden></span></button></nav>`;
}

function shell() {
  const u = state.user;
  const hubOpts = state.hubs.map((h) => `<option value="${esc(h.code)}" ${state.hub === h.code ? "selected" : ""}>${esc(h.name)}</option>`).join("");
  document.body.innerHTML = `
  <a class="skip-link" href="#view">Skip to main content</a>
  <div class="shell ${isStaff() ? "" : "has-bnav"}">
    <aside class="sidebar" id="sidebar" aria-label="Main menu">
      <div class="brand"><img class="brand-logo" src="/icons/logo-128.png" width="58" height="58" alt=""><div><div class="brand-name">${esc(state.settings.company_name || "Payroll")}</div><div class="brand-sub">Payroll & hub accounts</div></div></div>
      <button type="button" class="btn ghost icon sidebar-close" id="sidebar-close" aria-label="Close menu">${icon("x")}</button>
      <nav class="nav" id="nav" aria-label="Main">${menuItems().map((m) =>
        `${m.heading ? `<div class="nav-group">${esc(m.heading)}</div>` : ""}<a href="${m.path}" ${m.external ? 'target="_blank" rel="noopener"' : `data-link data-nav="${m.path}"`} title="${esc(m.label)}${m.external ? " (opens in a new tab)" : ""}">${icon(m.icon)}<span>${esc(m.label)}</span>${m.badge ? `<span class="count" id="pending-count" hidden></span>` : ""}${m.ordersBadge ? `<span class="count" id="orders-count" hidden></span>` : ""}</a>`).join("")}
      </nav>
      <div class="sidebar-foot">Signed in as <b>${esc(u.username)}</b><br>${esc(roleText(u.role))}${u.hub ? ` · hub ${esc(u.hub)}` : ""}</div>
    </aside>
    <div class="sidebar-backdrop" id="sidebar-backdrop"></div>
    <div class="main">
      <header class="topbar">
        <button type="button" class="btn ghost icon menu-btn" id="menu-btn" aria-label="Open menu" aria-controls="sidebar" aria-expanded="false">${icon("menu")}</button>
        <div class="crumbs" id="crumbs"></div>
        ${noSearch() ? "" : `<div class="gsearch" id="gsearch" role="search" aria-label="Search"></div>`}
        <div class="spacer"></div>
        <div class="filters" id="filters">
          ${isStaff() ? "" : u.hub ? `<span class="badge indigo plain">${icon("store")} ${esc(u.hub)}</span>` : `
          <select class="input sm hub-filter" id="hub-filter" aria-label="Hub filter">
            <option value="">All hubs</option>${hubOpts}</select>`}
          ${periodPicker()}
        </div>
        <button type="button" class="btn ghost icon" id="theme-btn" aria-label="Switch to dark theme">${icon("moon")}</button>
        <div class="user-wrap" style="position:relative">
          <button type="button" class="user-chip" id="user-chip" aria-haspopup="true" aria-expanded="false" aria-controls="user-menu">
            <span class="avatar" aria-hidden="true">${esc(initials(u.full_name))}</span>
            <span class="who"><b>${esc(u.full_name)}</b> <span>${esc(roleText(u.role))}</span></span>
            <span class="sr-only">, account menu</span>
          </button>
          <div class="menu" id="user-menu" hidden>
            <div style="padding:8px 10px"><b>${esc(u.full_name)}</b><div class="faint text-sm">${esc(u.username)} · ${esc(roleText(u.role))}</div></div><hr>
            <a href="/help" data-link id="menu-help">${icon("info")} Help</a>
            <a href="/shop" target="_blank" rel="noopener" id="menu-shop">${icon("bag")} View the shop</a>
            <a href="/account" data-link id="menu-account">${icon("lock")} Change password</a>
            <button type="button" id="logout">${icon("logout")} Sign out</button>
          </div>
        </div>
      </header>
      <div class="filterbar" id="filterbar"></div>
      <div id="wsbar"></div>
      <main class="content" id="view" tabindex="-1"></main>
    </div>
  </div>
  ${isStaff() ? "" : bottomNav()}`;
  ensureLive(); // the body was just replaced; put the screen-reader live regions back before anything is announced

  // Mobile: the hub/month filters move below the header so the sticky bar stays one row tall.
  const placeFilters = () => {
    const f = $("#filters");
    if (isMobile()) $("#filterbar").append(f); else $(".topbar .spacer").after(f);
  };
  matchMedia("(max-width: 860px)").addEventListener("change", () => { placeFilters(); syncSidebar(); });
  placeFilters();

  $("#menu-btn").onclick = () => (isMobile() ? setSidebar(true) : setRail(!rail));
  $("#sidebar-close").onclick = () => setSidebar(false);
  $("#bnav-more")?.addEventListener("click", () => setSidebar(true));
  $("#sidebar-backdrop").onclick = () => setSidebar(false);
  $("#sidebar").addEventListener("keydown", (e) => { if (e.key === "Escape" && isMobile()) { e.stopPropagation(); setSidebar(false); } });
  syncSidebar();

  $("#period-month").onchange = $("#period-year").onchange = () =>
    setPeriod(`${$("#period-year").value}-${String($("#period-month").value).padStart(2, "0")}`);
  $("#prev-period").onclick = () => setPeriod(shift(state.period, -1));
  $("#next-period").onclick = () => setPeriod(shift(state.period, 1));
  $("#hub-filter")?.addEventListener("change", async (e) => {
    if (!(await confirmLeave())) { e.target.value = state.hub; return; }
    state.hub = e.target.value; render();
  });
  $("#theme-btn").onclick = toggleTheme;
  if (!noSearch()) mountSearch($("#gsearch"), { navigate, state, scopeHub });
  setupUserMenu();
  applyTheme();
}

// ---- mobile sidebar
let sidebarOpen = false;
let rail = store.get("pr.rail2") === "1"; // desktop: icons-only sidebar, frees width for the sheets
function setRail(on) {
  rail = on;
  store.set("pr.rail2", on ? "1" : "0");
  syncSidebar();
}
function syncSidebar() {
  const sb = $("#sidebar");
  if (!sb) return;
  const mobile = isMobile();
  $(".shell").classList.toggle("rail", rail && !mobile);
  $("#menu-btn").setAttribute("aria-label", mobile ? "Open menu" : rail ? "Expand menu" : "Collapse menu");
  sb.classList.toggle("open", mobile && sidebarOpen);
  sb.inert = mobile && !sidebarOpen;                 // closed off-canvas menu: not focusable
  $("#sidebar-backdrop").classList.toggle("show", mobile && sidebarOpen);
  $("#menu-btn").setAttribute("aria-expanded", String(mobile ? sidebarOpen : !rail));
  $("#bnav-more")?.setAttribute("aria-expanded", String(mobile && sidebarOpen));
  $$(".shell > .main").forEach((m) => (m.inert = mobile && sidebarOpen)); // page behind the open menu
}
function setSidebar(open) {
  sidebarOpen = open;
  syncSidebar();
  if (open) setTimeout(() => $("#nav a.active, #nav a")?.focus(), 50);
  else if (isMobile()) ($("#bnav-more") || $("#menu-btn"))?.focus();
}

function shift(p, d) {
  const [y, m] = p.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + d, 1)).toISOString().slice(0, 7);
}
async function setPeriod(p) {
  if (!/^\d{4}-\d{2}$/.test(p) || p === state.period) return;
  if (!(await confirmLeave())) { syncPeriodPicker(); return; }
  state.period = p;
  store.set("pr.period", p);
  syncPeriodPicker();
  announce(`Pay period ${monthName(p)}`);
  render();
}
function syncPeriodPicker() {
  const [y, m] = state.period.split("-").map(Number);
  const ys = $("#period-year");
  if (!ys) return;
  if (![...ys.options].some((o) => +o.value === y)) ys.insertAdjacentHTML("beforeend", `<option>${y}</option>`);
  ys.value = String(y);
  $("#period-month").value = String(m);
}

function isDark() {
  const t = document.documentElement.dataset.theme;
  return t === "dark"; // light unless the user chose dark
}
function applyTheme() {
  // Light is the default. Dark is used only when the user chose it with the moon button (saved on this device).
  const t = store.get("pr.theme") === "dark" ? "dark" : "light";
  document.documentElement.dataset.theme = t;
  const tc = document.querySelector('meta[name="theme-color"]');
  if (tc) tc.content = getComputedStyle(document.documentElement).getPropertyValue("--bg").trim() || "#faf8f4";
  const b = $("#theme-btn");
  if (b) { b.innerHTML = icon(isDark() ? "sun" : "moon"); b.setAttribute("aria-label", isDark() ? "Switch to light theme" : "Switch to dark theme"); }
}
function toggleTheme() {
  store.set("pr.theme", isDark() ? "light" : "dark");
  applyTheme();
}

// ---- user menu (disclosure button: Enter/Space opens, Escape closes, focus returns)
function setupUserMenu() {
  const btn = $("#user-chip"), menu = $("#user-menu");
  const items = () => [...menu.querySelectorAll("a, button")];
  const open = (focusFirst) => { menu.hidden = false; btn.setAttribute("aria-expanded", "true"); if (focusFirst) items()[0].focus(); };
  const close = (returnFocus) => { menu.hidden = true; btn.setAttribute("aria-expanded", "false"); if (returnFocus) btn.focus(); };
  btn.addEventListener("click", (e) => { e.stopPropagation(); menu.hidden ? open(e.detail === 0) : close(false); });
  btn.addEventListener("keydown", (e) => { if (e.key === "ArrowDown") { e.preventDefault(); open(true); } });
  menu.addEventListener("keydown", (e) => {
    const list = items(), i = list.indexOf(document.activeElement);
    if (e.key === "Escape") { e.stopPropagation(); close(true); }
    else if (e.key === "ArrowDown") { e.preventDefault(); list[(i + 1) % list.length].focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); list[(i - 1 + list.length) % list.length].focus(); }
    else if (e.key === "Tab" && !e.shiftKey && i === list.length - 1) close(false);
  });
  menu.addEventListener("click", (e) => { if (e.target.closest("a")) close(false); });
  document.addEventListener("click", (e) => { if (!menu.hidden && !e.target.closest(".user-wrap")) close(false); });
  $("#logout").onclick = async () => {
    if (!(await confirmLeave())) return;
    await post("/api/auth/logout").catch(() => {});
    location.href = "/";
  };
}

export async function refreshPending() {
  try {
    const q = await get("/api/review-queue");
    state.pending = q.length;
    const el = $("#pending-count");
    if (el) { el.textContent = q.length; el.hidden = !q.length; el.setAttribute("aria-label", `${q.length} waiting`); }
    const dot = $("#more-dot");
    if (dot) { dot.hidden = !(q.length && can("review")); dot.setAttribute("aria-label", `${q.length} entries need review`); }
  } catch { /* ignore */ }
}

// The number of new shop orders waiting, beside "Shop orders" in the menu.
export async function refreshOrders() {
  if (!can("manage_orders")) return;
  try {
    const c = await get("/api/orders/counts");
    const el = $("#orders-count");
    if (el) { el.textContent = c.new; el.hidden = !c.new; el.setAttribute("aria-label", `${c.new} new orders`); }
  } catch { /* ignore */ }
}

// Every tab bar becomes a real tablist: roles, selected state, one tab stop, arrow keys (Enter or Space opens the focused tab).
let tabSeq = 0;
function enhanceTabs(root) {
  root.querySelectorAll(".tabs").forEach((bar) => {
    if (bar.dataset.aria) return;
    bar.dataset.aria = "1";
    bar.setAttribute("role", "tablist");
    const panel = root.querySelector("#pane");
    const tabs = () => [...bar.querySelectorAll("button")];
    const sync = () => tabs().forEach((b) => {
      const on = b.classList.contains("on");
      b.setAttribute("aria-selected", String(on));
      b.tabIndex = on ? 0 : -1;
      if (on && panel) panel.setAttribute("aria-labelledby", b.id);
    });
    tabs().forEach((b) => { b.setAttribute("role", "tab"); b.id ||= `tab-${++tabSeq}`; if (panel) b.setAttribute("aria-controls", "pane"); });
    if (panel) {
      panel.setAttribute("role", "tabpanel"); panel.tabIndex = 0;
      swipeTabs({
        el: panel,
        tabs: tabs().map((b) => b.id),
        getActive: () => bar.querySelector("button.on")?.id,
        setActive: (id) => bar.querySelector(`#${id}`)?.click(),
      });
    }
    sync();
    new MutationObserver(sync).observe(bar, { subtree: true, attributes: true, attributeFilter: ["class"] });
    bar.addEventListener("keydown", (e) => {
      const list = tabs(), i = list.indexOf(document.activeElement);
      const to = { ArrowRight: (i + 1) % list.length, ArrowLeft: (i - 1 + list.length) % list.length, Home: 0, End: list.length - 1 }[e.key];
      if (to === undefined || i < 0) return;
      e.preventDefault();
      list[to].focus();
    });
  });
}
// A tab bar wider than the screen fades at the edge that has more, so people know to swipe.
function fadeScrollers(root) {
  root.querySelectorAll(".tabs:not(.portal-tabs)").forEach((bar) => {
    const update = () => {
      bar.classList.toggle("fade-r", bar.scrollWidth - bar.clientWidth - bar.scrollLeft > 4);
      bar.classList.toggle("fade-l", bar.scrollLeft > 4);
    };
    bar.addEventListener("scroll", update, { passive: true });
    new ResizeObserver(update).observe(bar);
    const on = bar.querySelector("button.on");
    if (on) bar.scrollLeft = Math.max(0, on.offsetLeft - 24);
    update();
  });
}

let renderSeq = 0;
// Give every table an accessible name from the nearest heading above it (or the page title).
function nameTables(root) {
  root.querySelectorAll("table").forEach((t) => {
    if (t.querySelector("caption") || t.hasAttribute("aria-label") || t.hasAttribute("aria-labelledby")) return;
    const h = t.closest(".card")?.querySelector("h3, h2") || root.querySelector("h1");
    if (h?.textContent.trim()) t.setAttribute("aria-label", h.textContent.trim());
  });
}

const sep = `<span class="crumb-sep" aria-hidden="true">›</span>`;
function crumbsFor(route, mod) {
  if (route.ws) {
    const h = state.hubs.find((x) => x.code === route.ws.hub);
    const base = state.user.hub ? "" : `<a class="crumb-group" href="/hubs" data-link>Hubs</a>${sep}`;
    return `${base}<span class="crumb-group">${esc(h ? h.name : route.ws.hub)}</span>${sep}<b>${esc(route.ws.subLabel)}</b>`;
  }
  const sec = sectionOf(location.pathname);
  return sec ? `<span class="crumb-group">${esc(SECTIONS[sec].label)}</span>${sep}<b>${esc(mod.title)}</b>` : `<b>${esc(mod.title)}</b>`;
}

// The strip under the top bar: the sections of the open hub (with a hub switcher for the admin), or the pages of Payroll / Setup.
function drawBar(route) {
  const bar = $("#wsbar");
  if (!bar) return;
  const filter = $(".hub-filter");
  if (filter) filter.hidden = !!route?.ws; // inside a hub the hub is already chosen
  // On a phone, inside a hub the month picker joins the hub row; anywhere else it goes back to the filter row.
  const picker = $(".period-picker"), fbar = $("#filterbar");
  if (picker && $("#filters") && !$("#filters").contains(picker)) $("#filters").append(picker);
  if (fbar) fbar.style.display = "";
  if (route?.ws) {
    const { hub, tab, sub } = route.ws;
    const h = state.hubs.find((x) => x.code === hub);
    const base = `/hubs/${encodeURIComponent(hub)}`;
    const tabs = WS_TABS.filter((t) => (t.subs ? t.subs.some((x) => can(permOfPage(x[2]))) : can(t.perm || permOfPage(t.page))));
    const subs = (WS_TABS.find((t) => t.key === tab).subs || []).filter((x) => can(permOfPage(x[2])));
    bar.innerHTML = `<div class="ws">
      <div class="ws-top"><span class="ws-hub">${esc(h ? h.name : hub)}</span><span class="faint">${esc(hub)}</span>
        ${!state.user.hub && state.hubs.length > 1 ? `<label class="sr-only" for="ws-switch">Switch hub</label><select id="ws-switch" class="input sm">${state.hubs.map((x) => `<option value="${esc(x.code)}" ${x.code === hub ? "selected" : ""}>${esc(x.name)}</option>`).join("")}</select>` : ""}</div>
      <nav class="ws-tabs" aria-label="Hub sections">${tabs.map((t) => `<a href="${base}${t.key === "overview" ? "" : "/" + t.key}" data-link${t.key === tab ? ' aria-current="page"' : ""}>${esc(t.label)}</a>`).join("")}</nav>
      ${subs.length > 1 ? `<nav class="ws-sub" aria-label="${esc(route.ws.label)} pages">${subs.map((x) => `<a href="${base}/${tab}${x[0] ? "/" + x[0] : ""}" data-link${x[0] === sub ? ' aria-current="page"' : ""}>${esc(x[1])}</a>`).join("")}</nav>` : ""}</div>`;
    $("#ws-switch")?.addEventListener("change", (e) => navigate(location.pathname.replace(`/hubs/${hub}`, `/hubs/${e.target.value}`)));
    if (picker && fbar && matchMedia("(max-width: 860px)").matches) { $(".ws-top", bar).append(picker); fbar.style.display = "none"; }
    showActiveTab(bar);
    return;
  }
  const sec = route ? sectionOf(location.pathname) : null;
  if (sec) {
    const tabs = SECTIONS[sec].tabs.filter(([p]) => can(permOfPath(p)));
    bar.innerHTML = `<div class="ws"><nav class="ws-tabs" aria-label="${esc(SECTIONS[sec].label)} pages">${tabs.map(([p, l]) => `<a href="${p}" data-link${p === location.pathname ? ' aria-current="page"' : ""}>${esc(l)}</a>`).join("")}</nav></div>`;
    showActiveTab(bar);
    const viewEl = $("#view");
    if (viewEl && tabs.length > 1) {
      swipeTabs({
        el: viewEl,
        tabs: tabs.map(([p]) => p),
        getActive: () => location.pathname,
        setActive: (p) => navigate(p),
      });
    }
  } else bar.innerHTML = "";
}
// On a phone a long page introduction shows two lines with a "Read more" button, so the figures start higher.
function clampIntro(view) {
  if (!matchMedia("(max-width: 860px)").matches) return;
  const p = view.querySelector(".page-head p");
  if (!p || p.dataset.clamped || p.textContent.trim().length < 110) return;
  p.dataset.clamped = "1"; p.classList.add("clamp");
  const b = document.createElement("button");
  b.type = "button"; b.className = "more-link"; b.textContent = "Read more"; b.setAttribute("aria-expanded", "false");
  b.onclick = () => { const open = p.classList.toggle("open"); b.textContent = open ? "Show less" : "Read more"; b.setAttribute("aria-expanded", String(open)); };
  p.after(b);
}
// On a phone the tab strips scroll sideways; slide the open tab into view so it is never hidden off the edge (sideways only, the page does not move).
function showActiveTab(bar) {
  bar.querySelectorAll(".ws-tabs, .ws-sub, .portal-tabs").forEach((strip) => {
    const on = strip.querySelector('[aria-current="page"], button.on');
    if (!on || strip.scrollWidth <= strip.clientWidth) return;
    const s = strip.getBoundingClientRect(), a = on.getBoundingClientRect();
    strip.scrollLeft += a.left - s.left - (s.width - a.width) / 2;
  });
}

export async function render({ moveFocus = false, restoreY = 0 } = {}) {
  const seq = ++renderSeq;
  dirtyCheck = null;
  if (isStaff() && !["/me", "/account", "/help"].includes(location.pathname) && !/^\/me\/payslips\/\d{4}-\d{2}$/.test(location.pathname)) { const was = location.pathname; history.replaceState({}, "", "/me"); if (was !== "/") toast("That page isn't available to you, so here is your page.", "warn"); }
  const route = resolve(location.pathname);
  const { page, nav, params, perm, ws } = route;
  state.routeHub = ws ? ws.hub : "";
  $$("#nav a, #bnav a").forEach((a) => {
    const on = a.dataset.nav === nav;
    a.classList.toggle("active", on);
    if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
  if (sidebarOpen) { sidebarOpen = false; syncSidebar(); }
  // Fresh element each time so listeners attached by the previous page don't pile up.
  const old = $("#view");
  const view = old.cloneNode(false);
  old.replaceWith(view);
  view.setAttribute("aria-busy", "true");
  view.innerHTML = `<div class="loading-screen"><div class="spinner" role="img" aria-label="Loading"></div></div>`;
  const blocked = !page ? ["Page not found", "There is no page at this address."]
    : ws && !state.hubs.some((h) => h.code === ws.hub) ? ["Hub not found", "There is no hub with this code, or it is not yours."]
    : ws && state.user.hub && ws.hub !== state.user.hub ? ["No access", "This is another hub. You can open your own hub only."]
    : perm && !can(perm) ? ["No access", `Your role (${state.user.role}) cannot open this page.`] : null;
  if (blocked) {
    view.removeAttribute("aria-busy");
    document.title = `${blocked[0]} · ${state.settings.company_name || "Payroll"}`;
    $("#crumbs").innerHTML = `<b>${esc(blocked[0])}</b>`;
    drawBar(null);
    view.innerHTML = `<div class="page-head"><div><h1>${esc(blocked[0])}</h1><p>${esc(blocked[1])}</p></div></div><a class="btn" href="${isStaff() ? "/me" : "/"}" data-link>${isStaff() ? "Back to my page" : "Back to the dashboard"}</a>`;
    if (moveFocus) { const h = view.querySelector("h1"); h.tabIndex = -1; h.focus({ preventScroll: true }); }
    return;
  }
  try {
    const mod = await loadPage(page);
    if (seq !== renderSeq) return;
    drawBar(route);
    $("#crumbs").innerHTML = crumbsFor(route, mod);
    document.title = `${ws ? `${ws.subLabel} · ${state.hubs.find((h) => h.code === ws.hub)?.name || ws.hub}` : mod.title} · ${state.settings.company_name || "Payroll"}`;
    view.dataset.page = page; // lets the styles treat every page the same way
    document.body.dataset.page = page;
    // the hub and month bar is hidden on pages that do not use it; a page can ask for the month only (filters: "month")
    document.body.dataset.filters = mod.filters === false ? "none" : mod.filters === "month" ? "month" : "";
    await mod.render({ el: view, params, isCurrent: () => seq === renderSeq });
    if (seq === renderSeq) { clampIntro(view); showActiveTab(view); }
    if (seq !== renderSeq) return;
    view.removeAttribute("aria-busy");
    view.style.setProperty("--sx", navDir === "back" ? "-28px" : navDir === "fwd" ? "28px" : "0px");
    navDir = "";
    view.classList.add("page-in");
    // The entrance animations are tied to this class; taking it off afterwards means a page that redraws part of itself later does not replay them.
    setTimeout(() => view.classList.remove("page-in"), 1400);
    fxEnhance(view);
    nameTables(view);
    enhanceTabs(view);
    fadeScrollers(view);
    if (moveFocus) {
      // Move focus to the new page's heading so screen readers announce it and Tab starts at the content.
      const h1 = view.querySelector("h1");
      if (h1) { h1.tabIndex = -1; h1.focus({ preventScroll: true }); } else view.focus({ preventScroll: true });
      window.scrollTo(0, restoreY);
    }
  } catch (err) {
    if (seq !== renderSeq) return;
    view.removeAttribute("aria-busy");
    const offline = navigator.onLine === false;
    view.innerHTML = `<div class="alert err" role="alert">${icon("alert")}<div><b>Couldn't load this page.</b><br>${offline ? "You look to be offline. Check your connection, then try again." : "Something went wrong on our side. Try again in a moment."}<div class="faint text-sm" style="margin-top:6px">${esc(err.message)}</div><button type="button" class="btn" id="retry-load" style="margin-top:10px">Try again</button></div></div>`;
    $("#retry-load")?.addEventListener("click", () => render());
  }
}

// ---------------------------------------------------------------- boot

document.addEventListener("click", (e) => {
  const a = e.target.closest("a[data-link]");
  if (!a || e.ctrlKey || e.metaKey || e.shiftKey || a.target === "_blank") return;
  e.preventDefault();
  navigate(a.getAttribute("href"));
});
// Back/forward: if the page has unsaved edits, stay put unless the user confirms.
let currentPath = location.pathname + location.search;
const _push = history.pushState.bind(history);
// Back returns to where you were on the page: remember the scroll position of each address as you leave it.
history.scrollRestoration = "manual";
const scrollAt = new Map();
history.pushState = (s, t, url) => { scrollAt.set(currentPath, window.scrollY); _push(s, t, url); currentPath = location.pathname + location.search; };
const _replace = history.replaceState.bind(history);
history.replaceState = (s, t, url) => { _replace(s, t, url); currentPath = location.pathname + location.search; };
window.addEventListener("popstate", async () => {
  if (!state.user) return;
  const target = location.pathname + location.search;
  scrollAt.set(currentPath, window.scrollY);
  if (dirtyCount()) {
    _push({}, "", currentPath);              // undo the URL change while we ask
    if (!(await confirmLeave())) return;
    history.pushState({}, "", target);
  }
  currentPath = location.pathname + location.search;
  navDir = "back";
  render({ moveFocus: true, restoreY: scrollAt.get(currentPath) || 0 });
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && sidebarOpen) setSidebar(false); });
setUnauthorizedHandler(() => { if (state.user) { toast("Your session ended — please sign in again", "warn"); state.user = null; boot(); } });

export async function boot() {
  applyTheme();
  const s = await get("/api/auth/state");
  if (!s.user) {
    const login = (await import("./pages/login.js")).default;
    return login.render({ needsSetup: s.needs_setup, onDone: boot, company: s.company_name });
  }
  state.user = s.user;
  state.hub = ""; // every sign-in starts on "All hubs" (a coacher is fixed to their own hub just below)
  try {
    localStorage.removeItem("pr.hub"); // the old saved choice from earlier versions
    for (const k of Object.keys(sessionStorage)) if (k.startsWith("pr.range.")) sessionStorage.removeItem(k); // date choices start fresh at each sign-in too
    for (const k of Object.keys(localStorage)) if (k.startsWith("pr.range.")) localStorage.removeItem(k);
  } catch { /* private mode */ }
  if (isStaff()) { state.hubs = []; state.settings = { company_name: s.company_name }; }
  else if (s.hubs && s.settings) { state.hubs = s.hubs; state.settings = s.settings; }
  else [state.hubs, state.settings] = await Promise.all([get("/api/hubs"), get("/api/settings")]);
  if (state.user.hub) state.hub = state.user.hub;
  else if (state.hub && !state.hubs.some((h) => h.code === state.hub)) state.hub = "";
  // Signed in: /login is only the sign-in address, and /home is where the shop sends staff who open the home address (the host may show the shop there).
  if (location.pathname === "/login" || location.pathname === "/home") history.replaceState({}, "", "/");
  shell();
  await render();
  refreshOrders();
  warmPages();
}

// Once the first screen is up, fetch the code of the other pages in the background so the next tap has nothing to download.
function warmPages() {
  const names = [...new Set(NAV.filter((n) => n.page && (!n.perm || can(n.perm))).map((n) => n.page)), "employee", "hub"];
  const run = () => names.forEach((n) => loadPage(n).catch(() => {}));
  if ("requestIdleCallback" in window) requestIdleCallback(run, { timeout: 3000 }); else setTimeout(run, 1500);
}

// Start downloading this address's page code now, in parallel with the sign-in check, instead of after it.
{ const first = resolve(location.pathname).page; if (first) loadPage(first).catch(() => {}); }
boot().catch((e) => {
  document.body.innerHTML = `<main class="boot-fail" role="alert">
    <h1>The app could not start</h1>
    <p>This is usually a short problem with the internet connection or the server. It does not change or delete any data.</p>
    <p><button type="button" class="btn primary" id="boot-retry">Try again</button></p>
    <p class="muted">If it keeps happening, tell the person who looks after the system.</p>
    <details><summary>Technical detail</summary><p>${esc(e.message)}</p></details></main>`;
  document.getElementById("boot-retry").onclick = () => location.reload();
});


// Offline: say so quietly, and confirm when the connection is back (nothing is saved while offline).
window.addEventListener("offline", () => toast("You're offline. Changes can't be saved until you reconnect.", "warn"));
window.addEventListener("online", () => toast("Back online.", "ok"));
