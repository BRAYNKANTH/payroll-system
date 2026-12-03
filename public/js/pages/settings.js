import { get, put, post } from "../api.js";
import { state } from "../app.js";
import { $, $$, html, icon, toast, busy, LEVELS, isManagerLevel, positionDefaults } from "../ui.js";
import { isPhone, sectionScreens, stackTable } from "../phone.js";

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export default {
  filters: false, // this page has no use for the hub and month bar, so it is not shown
  title: "Settings",
  async render(ctx) {
    const { el } = ctx;
    const s = await get("/api/settings");
    const closed = String(s.closed_weekdays || "").split(",").filter(Boolean);
    const pd = positionDefaults(s);
    el.innerHTML = html`
      <div class="page-head"><div><h1>Settings</h1><p>Company details and the rules the payroll engine uses. Every change is recorded in the audit trail.</p></div></div>
      <form id="sf" class="stack">
        <div class="card"><div class="card-head"><div><h2>Company</h2></div></div><div class="card-body form-grid">
          <div class="field"><label>Company name</label><input class="input" name="company_name" value="${s.company_name}"></div>
        </div></div>

        <div class="card"><div class="card-head"><div><h2>Public shop</h2><div class="sub">The shop customers see at the home address. They order, you phone them, they pay in cash on delivery.</div></div></div><div class="card-body form-grid">
          <div class="field full"><label class="check"><input type="checkbox" name="shop_open" ${s.shop_open !== "0" ? "checked" : ""}> The shop is taking orders</label><span class="hint">Untick to stop new orders for a while. Customers still see the products.</span></div>
          <div class="field"><label>Phone number shown to customers</label><input class="input" name="shop_phone" inputmode="tel" maxlength="40" value="${s.shop_phone || ""}"></div>
          <div class="field full"><label>Note shown in the shop and on the checkout</label><input class="input" name="shop_note" maxlength="300" value="${s.shop_note || ""}"><span class="hint">For example how delivery works and when you phone the customer.</span></div>
        </div></div>

        <div class="card"><div class="card-head"><div><h2>Payroll rules</h2><div class="sub">Changes apply the next time a month is calculated</div></div></div><div class="card-body form-grid">
          <div class="field"><label>Flag when net pay changes by more than (%)</label><input class="input" name="net_pay_change_threshold" inputmode="decimal" value="${+(s.net_pay_change_threshold * 100).toFixed(4)}"></div>
          <div class="field"><label>Flag stock shortfall above (Rs / month)</label><input class="input" name="stock_shortfall_threshold" inputmode="decimal" value="${s.stock_shortfall_threshold / 100}"></div>
          <div class="field full"><span class="lbl">Days hubs are closed</span><span class="hint">Used to spot missing daily sheets</span>
            <div class="row" style="margin-top:6px">${DAYS.map((d, i) => html`<label class="badge plain" style="cursor:pointer;padding:6px 12px"><input type="checkbox" name="closed" value="${i}" ${closed.includes(String(i)) ? "checked" : ""}> ${d}</label>`)}</div></div>
        </div></div>

        <div class="card"><div class="card-head"><div><h2>Pay defaults by position</h2><div class="sub">Pre-filled when you add someone at that position. Each person can still have their own target and rates on their profile.</div></div></div>
          <div class="card-body flush"><div class="table-wrap"><table class="table" id="pd">
            <thead><tr><th scope="col">Position</th><th scope="col">Pay scheme</th><th scope="col" class="r">Target (Rs)</th><th scope="col" class="r">Basic (Rs)</th><th scope="col" class="r">Commission over target %</th>
              <th scope="col" class="r">Commission under target %</th><th scope="col" class="r">Food (Rs/day)</th><th scope="col" class="r">Food after days</th><th scope="col">Security</th></tr></thead>
            <tbody>${LEVELS.filter(([k]) => !isManagerLevel(k)).map(([k, l]) => { const d = pd[k] || {}; const sec = /^(fixed|pct_gross|pct_basic|pct_business):([\d.]+)/.exec(d.security_deduction_rule || "") || [];
              const inp = (f, v, w = 96) => html`<td class="r"><input class="input sm" style="width:${w}px;text-align:right" inputmode="decimal" data-l="${k}" data-f="${f}" aria-label="${l} ${f.replace(/_/g, " ")}" value="${v || ""}"></td>`;
              return html`<tr><th scope="row">${l}</th>
                <td><select class="input sm" style="min-width:150px" data-l="${k}" data-f="pay_scheme" aria-label="${l} pay scheme"><option value="over_target" ${d.pay_scheme !== "tiered" ? "selected" : ""}>Basic + over target</option><option value="tiered" ${d.pay_scheme === "tiered" ? "selected" : ""}>Tiered</option></select></td>
                ${inp("target", d.target)}${inp("basic_pay", d.basic_pay)}${inp("commission_pct", d.commission_rate ? +(d.commission_rate * 100).toFixed(4) : "", 70)}${inp("base_commission_pct", d.base_commission_rate ? +(d.base_commission_rate * 100).toFixed(4) : "", 70)}
                ${inp("food_per_day", d.food_per_day, 70)}${inp("food_min_days", d.food_min_days, 60)}
                <td><div class="row" style="gap:6px;flex-wrap:nowrap"><select class="input sm" data-l="${k}" data-f="sec_kind" aria-label="${l} security type" style="width:auto">${[["none", "None"], ["fixed", "Fixed Rs"], ["pct_gross", "% gross"], ["pct_basic", "% basic"], ["pct_business", "% business"]].map(([v, n]) => html`<option value="${v}" ${(sec[1] || "none") === v ? "selected" : ""}>${n}</option>`)}</select>
                  <input class="input sm" style="width:70px;text-align:right" inputmode="decimal" data-l="${k}" data-f="sec_value" aria-label="${l} security amount" value="${sec[2] || ""}"></div></td></tr>`; })}</tbody></table></div></div></div>

        <div class="card"><div class="card-head"><div><h2>Manager pay</h2><div class="sub">Applied to each manager every week, worked out from the daily sheets.</div></div></div><div class="card-body form-grid">
          <div class="field"><label>Default weekly target when a manager has none (Rs)</label><input class="input" name="manager_commission_threshold" inputmode="decimal" value="${s.manager_commission_threshold / 100}"></div>
          <div class="field"><label>Commission when the week reaches the target (%)</label><input class="input" name="manager_commission_high" inputmode="decimal" value="${+(s.manager_commission_high * 100).toFixed(4)}"></div>
          <div class="field"><label>Commission when the week is below the target (%)</label><input class="input" name="manager_commission_low" inputmode="decimal" value="${+(s.manager_commission_low * 100).toFixed(4)}"></div>
          <div class="field"><label>Rent (Rs / week)</label><input class="input" name="manager_rent_default" inputmode="decimal" value="${s.manager_rent_default / 100}"></div>
          <div class="field"><label>Hub fee (Rs / week)</label><input class="input" name="manager_hub_fee_default" inputmode="decimal" value="${s.manager_hub_fee_default / 100}"></div>
          <div class="field"><label>Security (% of weekly business)</label><input class="input" name="manager_security_rate" inputmode="decimal" value="${+(s.manager_security_rate * 100).toFixed(4)}"></div>
          <div class="form-section">Basic salary by position (Rs / month)</div>
          ${LEVELS.filter(([k]) => isManagerLevel(k)).map(([k, l]) => html`<div class="field"><label>${l}</label>
            <input class="input" inputmode="decimal" data-l="${k}" data-f="basic_pay" value="${pd[k]?.basic_pay || ""}"><span class="hint">Pre-filled when you add a ${l.toLowerCase()}</span></div>`)}
          <div class="form-section">Share of each sale paid to workers (used for product profit)</div>
          <div class="field"><label>Seller (%)</label><input class="input" name="product_seller_share" inputmode="decimal" value="${+(s.product_seller_share * 100).toFixed(4)}"></div>
          <div class="field"><label>His manager (%)</label><input class="input" name="product_manager_share" inputmode="decimal" value="${+(s.product_manager_share * 100).toFixed(4)}"><span class="hint">Seller and manager together are the most the workers get from a sale: 45% at first.</span></div>
          <div class="form-section">Retaining managers and the people above managers</div>
          <div class="field"><label>A manager is "retaining" when the month's sales (their own plus their team's) are below (Rs)</label><input class="input" name="manager_retain_threshold" inputmode="decimal" value="${s.manager_retain_threshold / 100}"></div>
          <div class="field"><label>A retaining manager earns this % of those sales (plus their basic salary)</label><input class="input" name="manager_retain_rate" inputmode="decimal" value="${+(s.manager_retain_rate * 100).toFixed(4)}"></div>
          <div class="field"><label>A manager's own sales earn the seller's rate (%)</label><input class="input" name="manager_own_sales_rate" inputmode="decimal" value="${+(s.manager_own_sales_rate * 100).toFixed(4)}"></div>
          <div class="field"><label>Promoting manager and coacher: share of sales (%). A promoting manager earns it on the groups of the managers directly under them; a coacher on everyone below</label><input class="input" name="senior_commission_rate" inputmode="decimal" value="${+(s.senior_commission_rate * 100).toFixed(4)}"><span class="hint">1% of the company's 55% share is 0.55%. To be confirmed with the owner.</span></div>
        </div></div>

        <div class="card"><div class="card-head"><div><h2>Sign-in</h2></div></div><div class="card-body form-grid">
          <div class="field"><label>Session length (hours)</label><input class="input" name="session_hours" inputmode="numeric" value="${s.session_hours}"></div>
        </div></div>

        <div class="row" style="justify-content:flex-end"><button class="btn primary" id="save">${icon("check")} Save settings</button></div>
      </form>
      <div class="card mt-4"><div class="card-head"><div><h2>Backup</h2><div class="sub">Download every record (staff, sheets, payroll, audit trail) as one file. Passwords are not included.</div></div>
        <button class="btn" id="backup">${icon("download")} Download backup</button></div><div class="card-body muted">Neon also keeps its own point-in-time history of the database. Download a copy here after each month is finalized and keep it somewhere safe.</div>
      <div class="card-body"><div class="row" style="justify-content:space-between;align-items:center;margin-bottom:8px"><b>Automatic backups</b><button class="btn sm" id="backup-now">Back up now</button></div>
        <p class="muted" style="margin:0 0 8px">A copy is made automatically once a day and before closing or reopening a month or deleting a product with its stock. The latest ten are kept.</p><ul class="till-lines" role="list" id="auto-backups" style="margin:0"></ul></div></div>`;
    if (isPhone()) {
      stackTable($("#pd"));
      const sections = [...el.querySelectorAll("#sf > .card, #sf ~ .card")].map((c) => ({ el: c, title: c.querySelector("h2, h3")?.textContent.trim() || "Section", sub: c.querySelector(".sub")?.textContent.trim() || "" }));
      sectionScreens({ container: el, sections, saveRow: $("#save").closest(".row"), noun: "Settings" });
    }
    // Backups kept inside the database: made before closing a month, reopening one or deleting a product with its stock, and once a day.
    const drawBackups = async () => {
      const list = await get("/api/auto-backups");
      $("#auto-backups").innerHTML = list.length ? list.map((b) => `<li><span><b>${b.reason}</b> <span class="muted">${b.created_at.slice(0, 16).replace("T", " ")} UTC · ${(b.size / 1048576).toFixed(1)} MB</span></span><a class="btn sm" href="/api/auto-backups/${b.id}/download" download>Download</a></li>`).join("")
        : `<li class="muted">No automatic backups yet.</li>`;
    };
    drawBackups();
    $("#backup-now").onclick = (e) => busy(e.currentTarget, async () => { await post("/api/auto-backups"); toast("Backup made"); await drawBackups(); });
    $("#backup").onclick = (e) => busy(e.currentTarget, async () => {
      const res = await fetch("/api/backup", { credentials: "same-origin" });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "Backup failed");
      const name = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") || "")?.[1] || "payroll-backup.json";
      const a = document.createElement("a");
      a.href = URL.createObjectURL(await res.blob());
      a.download = name;
      a.click();
      toast("Backup downloaded");
    });
    $("#sf").onsubmit = (e) => {
      e.preventDefault();
      busy($("#save"), async () => {
        const f = new FormData(e.target);
        const v = {};
        $$("#sf [data-l]").forEach((x) => { (v[x.dataset.l] ||= {})[x.dataset.f] = x.value.trim(); });
        const position_defaults = {};
        for (const [level, d] of Object.entries(v)) {
          position_defaults[level] = {
            pay_scheme: d.pay_scheme, target: d.target, basic_pay: d.basic_pay,
            commission_rate: d.commission_pct ? Number(d.commission_pct) / 100 : 0, base_commission_rate: d.base_commission_pct ? Number(d.base_commission_pct) / 100 : 0,
            food_per_day: d.food_per_day, food_min_days: d.food_min_days,
            security_deduction_rule: !d.sec_kind || d.sec_kind === "none" ? "none" : `${d.sec_kind}:${d.sec_value || 0}`,
          };
        }
        const saved = await put("/api/settings", {
          position_defaults: JSON.stringify(position_defaults),
          company_name: f.get("company_name"), shop_open: f.get("shop_open") ? "1" : "0", shop_phone: f.get("shop_phone"), shop_note: f.get("shop_note"), company_account_no: f.get("company_account_no"),
          net_pay_change_threshold: Number(f.get("net_pay_change_threshold")) / 100,
          stock_shortfall_threshold: f.get("stock_shortfall_threshold"),
          closed_weekdays: f.getAll("closed").join(","),
          session_hours: f.get("session_hours"),
          manager_commission_threshold: f.get("manager_commission_threshold"),
          manager_commission_high: Number(f.get("manager_commission_high")) / 100,
          manager_commission_low: Number(f.get("manager_commission_low")) / 100,
          manager_rent_default: f.get("manager_rent_default"),
          manager_hub_fee_default: f.get("manager_hub_fee_default"),
          manager_security_rate: Number(f.get("manager_security_rate")) / 100,
          manager_retain_threshold: f.get("manager_retain_threshold"),
          manager_retain_rate: Number(f.get("manager_retain_rate")) / 100,
          manager_own_sales_rate: Number(f.get("manager_own_sales_rate")) / 100,
          senior_commission_rate: Number(f.get("senior_commission_rate")) / 100,
          product_seller_share: Number(f.get("product_seller_share")) / 100,
          product_manager_share: Number(f.get("product_manager_share")) / 100,
        });
        state.settings = saved;
        toast("Settings saved");
      });
    };
  },
};
