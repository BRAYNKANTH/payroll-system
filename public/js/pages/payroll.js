import { get, post, qs } from "../api.js";
import { state, can, scopeHub, refreshPending } from "../app.js";
import { readQuery, writeQuery, exportButtons, $, $$, html, icon, money, compact, badge, toast, busy, drawer, dataTable, monthName, dateTime, emptyState, levelLabel, announce, confirmDialog } from "../ui.js";
import { openBreakdown, FLAG_HELP, flagLabel } from "./breakdown.js";

let filter = "all";
let search = "";

// pending / part paid / paid, next to the amount paid. Nothing is shown for someone with no salary to pay.
export const payBadge = (r) => (r.pay_status === "paid" ? badge("green", "Paid") : r.pay_status === "part" ? badge("amber", "Part paid") : r.pay_status === "pending" ? badge("blue", "Not paid") : "");

export default {
  title: "Salaries",
  periodic: true,
  async render(ctx) {
    const { el } = ctx;
    { const o = readQuery({ filter, q: search }); filter = o.filter; search = o.q; }
    const p = state.period;
    const [data, dash] = await Promise.all([get(`/api/payroll/${p}?slim=1`), get("/api/dashboard" + qs({ period: p, hub: scopeHub() }))]);
    const all = data.rows.filter((r) => !scopeHub() || r.hub === scopeHub());
    const finalized = data.status === "finalized";
    const count = (s) => all.filter((r) => r.status === s).length;
    const noted = all.filter((r) => r.flags?.length).length; // lines with a note to look at (nothing waits for approval)
    const calculated = all.length > 0;
    const sum = (k, rows = all) => rows.reduce((t, r) => t + r[k], 0);
    const k = dash.kpis;
    const sellers = all.filter((r) => r.role === "guy"), managers = all.filter((r) => r.role === "manager");
    const unpaidRows = all.filter((r) => r.pay_status === "pending" || r.pay_status === "part"), unpaidN = unpaidRows.length;
    const paidSum = all.reduce((t, r) => t + (r.paid || 0), 0);
    const bankSellers = sum("disbursed_amount", sellers), bankManagers = sum("disbursed_amount", managers);

    el.innerHTML = html`
      <div class="page-head">
        <div><h1>Salaries — ${monthName(p)}</h1><p>What each person earns this month, worked out from the daily and stock sheets. To change a figure, correct the sheet it comes from${can("run_payroll") && !finalized ? ", then press “Update salary figures”" : ""}.</p></div>
        <div class="actions">
          ${calculated ? exportButtons("register", { period: p }) : ""}
          ${badge(data.status)}
          ${can("finalize") && !scopeHub() && calculated && !finalized ? html`<button class="btn primary" id="close-month">${icon("lock")} Close month</button>` : ""}
          ${can("finalize") && !scopeHub() && finalized ? html`<button class="btn" id="reopen-month">${icon("refresh")} Reopen month</button>` : ""}
          ${can("run_payroll") && calculated && unpaidN ? html`<button class="btn ${finalized ? "primary" : ""}" id="pay-all">${icon("check")} Mark as paid</button>` : ""}
          ${can("run_payroll") && !finalized ? html`<button class="btn ${calculated ? "" : "primary"}" id="run">${icon("refresh")} ${calculated ? "Update salary figures" : "Work out salaries"}</button>` : ""}
        </div>
      </div>

      ${calculated ? html`
      <div class="grid kpis mb-4">
        <div class="card kpi"><div class="label"><span class="icon">${icon("users")}</span>Employees</div><div class="value">${all.length}</div>
          <div class="foot">${noted ? `${noted} with a note to look at` : "No notes to look at"}</div></div>
        <div class="card kpi"><div class="label"><span class="icon">${icon("wallet")}</span>Sellers' gross earnings</div><div class="value"><small>Rs</small>${compact(sum("gross_earnings", all.filter((r) => r.role === "guy")))}</div><div class="foot"><b class="num">Rs ${money(sum("gross_earnings", all.filter((r) => r.role === "guy")))}</b><span class="kpi-note"> · Sellers, distributors and supervisors. Managers are listed separately.</span></div></div>
        <div class="card kpi"><div class="label"><span class="icon amber">${icon("coins")}</span>Sellers' deductions</div><div class="value"><small>Rs</small>${compact(sum("total_deductions", all.filter((r) => r.role === "guy")))}</div><div class="foot"><b class="num">Rs ${money(sum("total_deductions", all.filter((r) => r.role === "guy")))}</b><span class="kpi-note"> · Money to settle up, stock shortfall, personal deductions, security</span></div></div>
        <div class="card kpi"><div class="label"><span class="icon green">${icon("wallet")}</span>Salaries (everyone)</div><div class="value"><small>Rs</small>${compact(sum("disbursed_amount"))}</div><div class="foot"><b class="num">Rs ${money(sum("disbursed_amount"))}</b><span class="kpi-note"> · Paid so far Rs ${money(paidSum)}${unpaidN ? ` · ${unpaidN} still to pay` : all.some((r) => r.disbursed_amount > 0) ? " · everyone is paid" : ""}</span></div></div>
      </div>

      <p class="reconcile" id="reconcile"><b>How the salary total adds up:</b> sellers Rs <span class="num">${money(bankSellers)}</span> + managers Rs <span class="num">${money(bankManagers)}</span> = <b class="num">Rs ${money(bankSellers + bankManagers)}</b> in total. Sellers' net pay before the opening balance is Rs <span class="num">${money(sum("net_pay", sellers))}</span>.</p>

      <div class="card">
        <div class="card-head">
          <div class="row">
            <div class="seg" id="pay-filters" role="group" aria-label="Show">${[["all", "All"], ["review", `With notes (${noted})`], ["guy", "Sales staff"], ["manager", "Managers"], ["unpaid", `Not paid (${unpaidN})`]].map(([f, l]) => html`<button type="button" data-f="${f}" class="${filter === f ? "on" : ""}" aria-pressed="${filter === f ? "true" : "false"}">${l}</button>`)}</div>
            <div class="search"><span>${icon("search")}</span><input class="input sm" id="q" aria-label="Search employees" placeholder="Search name, ID or hub" value="${search}" style="width:220px"></div>
          </div>
          <details class="more-menu"><summary class="btn sm">More views and downloads</summary><div class="more-list">
            <a href="/api/payroll/${p}/register" target="_blank" rel="noopener">${icon("eye")} Register (print view)</a>
            ${can("export") ? html`<a href="/api/payroll/${p}/register.csv">${icon("download")} Register as CSV</a>` : ""}
            <a href="/api/payroll/${p}/payslips" target="_blank" rel="noopener">${icon("printer")} All payslips (print view)</a>
            ${can("view_pay") ? html`<a href="/api/export/salary-payments.xlsx?period=${p}">${icon("download")} Salary payments (Excel)</a><a href="/api/export/salary-payments.pdf?period=${p}">${icon("file")} Salary payments (PDF)</a>` : ""}
          </div></details>
        </div>
        ${noted ? html`<details class="flag-legend"><summary>What do the notes mean?</summary>
          <p class="muted">A note never stops anything. It points at something worth a look before you close the month. Tap a person to see what to do.</p>
          <dl>${[...new Set(all.flatMap((r) => r.flags.map((f) => f.code)))].map((c) => html`<div><dt>${flagLabel(c)}</dt><dd>${FLAG_HELP[c]?.what || ""}</dd></div>`)}</dl></details>` : ""}
        <div class="card-body flush" id="table"></div>
      </div>` : html`<div class="card">${emptyState("Salaries not worked out yet",
        can("run_payroll") ? "When the sheets are in, press “Work out salaries”. You can update the figures as often as you like." : "The admin needs to work out the salaries for this month.", "play",
        can("run_payroll") && !finalized ? `<button class="btn primary" id="run2">Work out salaries</button>` : "")}</div>`}`;

    const hubName = (c) => state.hubs.find((h) => h.code === c)?.name || c;
    const drawTable = () => {
      const q = search.toLowerCase();
      const rows = all.filter((r) =>
        (filter === "all" || (filter === "review" ? !!r.flags?.length : filter === "unpaid" ? r.pay_status === "pending" || r.pay_status === "part" : r.role === filter)) &&
        (!q || r.name.toLowerCase().includes(q) || r.employee_id.toLowerCase().includes(q) || hubName(r.hub).toLowerCase().includes(q)));
      // One list of everyone, by name. Click a heading to sort; the hub is a column, and the totals row adds up whatever is shown.
      rows.sort((a, b) => a.name.localeCompare(b.name));
      $("#table").innerHTML = dataTable({
        rows, footer: true, pageSize: 25, empty: "No matching employees", emptyHint: "Try a different search, or clear the filters.",
        card: (r) => html`<span class="mc-main"><b>${r.name}</b><span class="mc-sub">${r.employee_id} · ${levelLabel(r.staff_level)} · ${hubName(r.hub)}</span>
            ${r.flags.length ? html`<span class="mc-flags">${r.flags.map((f) => html`<span class="chip">${flagLabel(f.code)}</span>`)}</span>` : ""}</span>
          <span class="mc-end"><b class="${r.net_pay < 0 ? "neg" : ""}">${money(r.net_pay)}</b><br>${badge(r.status)}</span>`,
        summary: (rs) => `${rs.length} ${rs.length === 1 ? "person" : "people"} · net pay Rs ${money(sum("net_pay", rs))} · salary Rs ${money(sum("disbursed_amount", rs))}`,
        onRow: (r) => openBreakdown(r, p, { finalized, onChange: () => this.render(ctx) }),
        rowLabel: (r) => `Open pay details for ${r.name}`,
        cols: [
          { key: "name", label: "Employee", render: (r) => html`<div class="who"><div><b>${r.name}</b><span>${r.employee_id}</span></div></div>`, total: (rs) => `${rs.length} employees` },
          { key: "hub", label: "Hub", render: (r) => hubName(r.hub) },
          { key: "role", label: "Position", render: (r) => badge(r.role, levelLabel(r.staff_level)) },
          { key: "opening_balance", label: "Opening", align: "r", render: (r) => html`<span class="${r.opening_balance < 0 ? "neg" : ""}">${money(r.opening_balance)}</span>`, total: (rs) => money(sum("opening_balance", rs)) },
          { key: "gross_earnings", label: "Gross", align: "r", render: (r) => money(r.gross_earnings), total: (rs) => money(sum("gross_earnings", rs)) },
          { key: "total_deductions", label: "Deductions", align: "r", render: (r) => money(r.total_deductions), total: (rs) => money(sum("total_deductions", rs)) },
          { key: "net_pay", label: "Net pay", align: "r", render: (r) => html`<b class="${r.net_pay < 0 ? "neg" : ""}">${money(r.net_pay)}</b>`, total: (rs) => money(sum("net_pay", rs)) },
          { key: "disbursed_amount", label: "Salary", align: "r", render: (r) => money(r.disbursed_amount), total: (rs) => money(sum("disbursed_amount", rs)) },
          { key: "paid", label: "Paid", align: "r", render: (r) => html`${r.paid ? money(r.paid) : "—"} ${payBadge(r)}`, total: (rs) => money(sum("paid", rs)) },
          { key: "closing_balance", label: "Closing", align: "r", render: (r) => html`<span class="${r.closing_balance < 0 ? "neg" : ""}">${money(r.closing_balance)}</span>`, total: (rs) => money(sum("closing_balance", rs)) },
          { key: "status", label: "Status", render: (r) => html`${badge(r.status)}${r.flags.length ? html`<div style="margin-top:4px">${r.flags.map((f) => html`<span class="chip" title="${FLAG_HELP[f.code]?.what || f.message}">${flagLabel(f.code)}</span>`)}</div>` : ""}` },
        ],
      }).toString();
      return rows.length;
    };
    // After a filter or search, say how many people are shown (search waits for a pause in typing).
    const shownText = (n) => `${n} ${n === 1 ? "person" : "people"} shown`;
    let typing;
    if (calculated) {
      drawTable();
      $$("#pay-filters button", el).forEach((b) => (b.onclick = () => {
        filter = b.dataset.f;
        writeQuery({ filter, q: search }, { filter: "all", q: "" });
        $$("#pay-filters button", el).forEach((x) => { x.classList.toggle("on", x === b); x.setAttribute("aria-pressed", String(x === b)); });
        announce(shownText(drawTable()));
      }));
      $("#q").oninput = (e) => {
        search = e.target.value;
        writeQuery({ filter, q: search }, { filter: "all", q: "" });
        const n = drawTable();
        clearTimeout(typing);
        typing = setTimeout(() => announce(shownText(n)), 600);
      };
    }

    const run = (e) => busy(e.currentTarget, async () => {
      const r = await post(`/api/payroll/${p}/run`);
      toast(`Worked out ${r.employees} people`);
      this.render(ctx);
    });
    // Closing the month is final: salaries are worked out once more, the month's sheets are locked and sellers can open their payslips.
    $("#close-month")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      const month = monthName(p);
      const ok = await confirmDialog({
        title: `Close ${month}?`,
        message: `<ul style="margin:0;padding-left:18px;line-height:1.7">
          <li><b>${all.length}</b> people · salaries <b>Rs ${money(sum("disbursed_amount"))}</b></li>
          <li>Salaries are worked out once more from the latest sheets.</li>
          <li>The daily, stock and allowance entries for ${month} are <b>locked</b>. They cannot be changed afterwards.</li>
          <li>Sellers can then open their payslips.</li></ul>
          <p style="margin:12px 0 0">Closing is meant to be final. If a mistake is found later, the admin can reopen the month, with a reason that is kept.</p>`,
        confirmText: `Close ${month}`, danger: true,
      });
      if (!ok) return;
      await busy(btn, async () => {
        try { await post(`/api/payroll/${p}/finalize`); }
        catch (err) { throw new Error(String(err.message).replace(/^Finalize earlier periods first: (.+)$/, (_, m) => `Close the earlier months first: ${m.split(", ").map((x) => monthName(x)).join(", ")}`)); }
        toast(`${month} is closed. Payslips are ready.`, "ok");
        refreshPending();
        this.render(ctx);
      });
    });
    // Reopen a closed month to correct it. A copy of the data is made first, and the reason is kept in the audit trail.
    $("#reopen-month")?.addEventListener("click", async (e) => {
      const btn = e.currentTarget;
      const reason = await confirmDialog({ title: `Reopen ${monthName(p)}?`, danger: true, confirmText: "Reopen month",
        message: `The sheets of ${monthName(p)} can be changed again and the payslips are no longer final. A backup is made first. Close the month again when the corrections are done.`,
        input: { label: "Why is it being reopened?", placeholder: "For example: a wrong sale was entered for D5", required: true } });
      if (!reason) return;
      await busy(btn, async () => { await post(`/api/payroll/${p}/reopen`, { reason }); toast(`${monthName(p)} is open again`, "ok"); refreshPending(); this.render(ctx); });
    });
    // Mark as paid: everyone who still has something to pay (the amounts left), by cash, cheque or bank, on a date.
    $("#pay-all")?.addEventListener("click", () => {
      const today = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
      const left = unpaidRows.reduce((t, r) => t + (r.disbursed_amount - (r.paid || 0)), 0);
      const dr = drawer({
        title: "Mark salaries as paid",
        body: html`<p class="muted" style="margin-top:0">${unpaidN} ${unpaidN === 1 ? "person has" : "people have"} Rs ${money(left)} still to pay. This records that the whole amount left was paid to each of them. For one person, or a part payment, open the person and add a payment there.</p>
          <form id="pf" class="form-grid" autocomplete="off" novalidate>
            <div class="field"><label for="pa-method">How it was paid</label><select class="input" id="pa-method" name="method"><option value="bank">Bank</option><option value="cash">Cash</option><option value="cheque">Cheque</option><option value="other">Other</option></select></div>
            <div class="field"><label for="pa-date">Paid on</label><input class="input" type="date" id="pa-date" name="paid_on" value="${today}" max="${today}"></div>
            <div class="field full"><label for="pa-note">Note (optional)</label><input class="input" id="pa-note" name="note" maxlength="200" placeholder="For example: November salaries"></div></form>`.toString(),
        foot: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="pa-save">Mark ${unpaidN} as paid</button>`,
      });
      $("#pa-save", dr.panel).onclick = (e) => busy(e.currentTarget, async () => {
        const v = Object.fromEntries(new FormData($("#pf", dr.panel)));
        const r = await post(`/api/payroll/${p}/payments/bulk`, v);
        toast(`${r.paid_people} marked as paid · Rs ${money(r.amount)}`); dr.close(); this.render(ctx);
      });
    });
    $("#run")?.addEventListener("click", run);
    $("#run2")?.addEventListener("click", run);
  },
};
