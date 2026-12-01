import { state, isStaff, can } from "../app.js";
import { ADMIN_GUIDES, COACHER_GUIDES, MANAGER_GUIDES, MISTAKES } from "./guides.js";
import { html, raw, icon, esc } from "../ui.js";
import { GLOSSARY } from "./portal.js";

// One Help page, reachable from the account menu on every screen (same place for everyone).
export default {
  filters: false, // this page has no use for the hub and month bar, so it is not shown
  title: "Help",
  async render({ el }) {
    const staff = isStaff();
    const tips = staff
      ? [["See my numbers", "Open My page. The tabs along the bottom show Sell, This month, Payslips and more."],
         ["Come back to a section", "Each tab has its own address, so the Back button moves between tabs."],
         ["Refresh", "Use the Refresh button, or pull the page down, to get the latest figures."]]
      : [["Find a person or a hub", "Press / (or Ctrl+K) to jump to the search box. Pick a result to open it. Your recent picks show when the box is empty."],
         ["Change the month", "Use the month picker at the top. Every page shows that month."],
         ["Share or come back to a filtered list", "Search and filter choices are kept in the address, so Back, bookmarks and shared links show the same list."],
         ["Undo a mistake", "Sheets warn you before you leave with unsaved changes. Forms ask before they throw away what you typed."]];
    // How do I…: the steps for what this person does, by role.
    const coacher = !!state.user?.hub && can("stock");
    const manager = !staff && !can("read") && can("read_team");
    const guides = staff ? [] : coacher ? COACHER_GUIDES : manager ? MANAGER_GUIDES : ADMIN_GUIDES;
    const guideCards = guides.map(([t, steps, [href, label]]) => `<details class="guide card"><summary><b>${esc(t)}</b></summary>
      <ol>${steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol><a class="btn sm" href="${href}" data-link>${esc(label)}</a></details>`).join("");
    const mistakes = staff || manager ? "" : `<div class="card"><div class="card-head"><h2>I made a mistake. How do I fix it?</h2></div><div class="card-body flush"><div class="table-wrap" tabindex="-1"><table class="table">
      <thead><tr><th scope="col">What went wrong</th><th scope="col">Where to fix it</th><th scope="col">What happens</th></tr></thead>
      <tbody>${MISTAKES.map(([a, b, c]) => `<tr><th scope="row" class="name">${esc(a)}</th><td>${esc(b)}</td><td class="muted">${esc(c)}</td></tr>`).join("")}</tbody></table></div></div></div>`;
    el.innerHTML = html`
      <div class="page-head"><div><h1>Help</h1><p>${guides.length ? "How do I…? Steps for the things you do, then where to fix a mistake, and what the words mean." : "Getting around, and what the words mean."}</p></div></div>
      ${guides.length ? raw(`<h2 class="section-title">How do I…</h2><div class="guides">${guideCards}</div>`) : ""}
      ${raw(mistakes)}
      <div class="card"><div class="card-head"><h2>Getting around</h2></div><div class="card-body"><dl class="glossary">${raw(tips.map(([t, d]) => `<dt>${esc(t)}</dt><dd>${esc(d)}</dd>`).join(""))}</dl></div></div>
      <div class="card"><div class="card-head"><h2>What do these words mean?</h2></div><div class="card-body"><dl class="glossary">${raw(GLOSSARY.map(([t, d]) => `<dt>${esc(t)}</dt><dd>${esc(d)}</dd>`).join(""))}</dl></div></div>
      <div class="card"><div class="card-head"><h2>Need a hand?</h2></div><div class="card-body"><p style="margin:0">${icon("info")} Ask your hub coacher or manager. If you cannot sign in, ask the office to set a new password for you${state.settings?.company_name ? ` (${esc(state.settings.company_name)})` : ""}.</p></div></div>`;
  },
};
