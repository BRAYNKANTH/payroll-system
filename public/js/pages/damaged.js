// Damaged stock: broken, expired or leaked pieces are taken out of a stock, with the reason, and valued at the purchase price.
// The admin records damage in the office; a hub's coacher records it in the hub or with one of the hub's sellers.
import { get, post, put, del, qs } from "../api.js";
import { state, can, scopeHub } from "../app.js";
import { exportButtons, confirmDialog, editDialog, $, $$, html, icon, money, toast, busy, drawer, emptyState, dateLabel } from "../ui.js";
import { today } from "../range.js";

const KIND = { office: "Office", hub: "Hub", seller: "Seller" };

export default {
  title: "Damaged stock",
  filters: "month",
  async render(ctx) {
    const { el } = ctx;
    const hub = scopeHub() || "";
    const isCoacher = !!state.user.hub;
    const d = await get("/api/damaged" + qs({ period: state.period, hub }));
    const canRecord = can("stock") || can("manage_products");
    const where = isCoacher || hub ? (state.hubs.find((h) => h.code === (state.user.hub || hub))?.name || "this hub") : "all hubs and the office";
    el.innerHTML = html`<div class="page-head"><div><h1>Damaged stock</h1><p>Pieces that are broken, expired or leaked, taken out of stock with the reason and valued at the purchase price. Showing ${where}.</p></div>
        <div class="actions">${exportButtons("damaged", { period: state.period, hub })}${canRecord ? html`<button type="button" class="btn primary" id="dm-add">${icon("plus")} Record damaged</button>` : ""}</div></div>
      <div class="grid kpis hub-kpis mb-4">
        <div class="card kpi"><div class="label">Damaged pieces</div><div class="value">${d.totals.pieces}</div><div class="foot">${d.entries.length} record${d.entries.length === 1 ? "" : "s"}</div></div>
        <div class="card kpi"><div class="label">Cost at purchase price</div><div class="value neg"><small>Rs</small>${money(d.totals.cost)}</div><div class="foot">${d.by_reason.length ? d.by_reason.map((r) => `${r.reason}: ${r.pieces}`).join(" · ") : "Nothing damaged"}</div></div>
      </div>
      ${d.entries.length ? html`<div class="card"><div class="table-wrap" tabindex="-1"><table class="table">
        <caption class="sr-only">Damaged stock for ${state.period}</caption>
        <thead><tr><th scope="col">Date</th><th scope="col">Where</th><th scope="col">Product</th><th scope="col" class="r">Pieces</th><th scope="col">Reason</th><th scope="col" class="r">Cost</th><th scope="col"><span class="sr-only">Actions</span></th></tr></thead>
        <tbody>${d.entries.map((e) => html`<tr>
          <td>${dateLabel(e.date)}</td>
          <td>${KIND[e.kind]}${e.kind !== "office" ? html` · ${e.hub_name || e.hub}` : ""}${e.seller_name ? html`<div class="faint text-sm">${e.seller_name}</div>` : ""}</td>
          <td><b>${e.product}</b>${e.note ? html`<div class="faint text-sm">${e.note}</div>` : ""}</td>
          <td class="r">${e.qty}</td><td>${e.reason}</td><td class="r neg">${money(e.cost)}</td>
          <td class="r">${canRecord && (state.user.role === "admin" || (e.kind === "office") === !isCoacher) ? html`<button type="button" class="btn sm" data-edit-dm="${e.id}" aria-label="Edit the record of ${e.qty} ${e.product}">Edit</button> <button type="button" class="btn sm" data-undo="${e.id}" aria-label="Remove the record of ${e.qty} ${e.product}">Put back</button>` : ""}</td></tr>`)}</tbody></table></div></div>`
        : html`<div class="card">${emptyState("Nothing damaged this month", canRecord ? "Press Record damaged when pieces are broken, expired or leaked." : "Damaged pieces appear here when they are recorded.", "box")}</div>`}`.toString();

    $$("[data-edit-dm]", el).forEach((b) => (b.onclick = () => {
      const e = d.entries.find((x) => String(x.id) === b.dataset.editDm);
      editDialog({ title: `Edit damaged: ${e.product}`, intro: "Change the pieces, the reason or the note. The pieces cannot be more than were held there.",
        fields: [{ name: "qty", label: "Damaged pieces", value: e.qty, inputmode: "numeric", maxlength: 6 },
          { name: "reason", label: "Reason", value: e.reason, options: d.reasons.map((r) => [r, r]).concat(d.reasons.includes(e.reason) ? [] : [[e.reason, e.reason]]) },
          { name: "note", label: "Note", value: e.note || "", maxlength: 200 }],
        save: async (v) => { await put(`/api/damaged/${e.id}`, { qty: v.qty.replace(/,/g, ""), reason: v.reason, note: v.note }); toast("Record updated"); this.render(ctx); } });
    }));
    $$("[data-undo]", el).forEach((b) => (b.onclick = async () => {
      if (!(await confirmDialog({ title: "Put these pieces back?", message: "The record is removed and the pieces go back into that stock.", confirmText: "Put back" }))) return;
      await busy(b, async () => { await del(`/api/damaged/${b.dataset.undo}`); toast("Record removed"); this.render(ctx); });
    }));
    if (canRecord) $("#dm-add").onclick = () => record(() => this.render(ctx));
  },
};

async function record(done) {
  const isCoacher = !!state.user.hub;
  const isAdmin = state.user.role === "admin";
  const hub = state.user.hub || (isAdmin ? scopeHub() || "" : ""); // the admin records in the hub they are looking at
  let sellers = [];
  if (hub) {
    try { sellers = (await get("/api/stock-issues" + qs({ date: today(), hub }))).sellers || []; } catch { /* the seller choice stays empty */ }
  }
  const kinds = [...(isCoacher ? [] : [["office", "In the office"]]), ...(hub ? [["hub", "In the hub"], ["seller", "With a seller"]] : [])];
  const dr = drawer({
    title: "Record damaged stock",
    body: `<div class="field"><label for="dm-kind">Where were they</label><select class="input" id="dm-kind">${kinds.map(([v, l]) => `<option value="${v}">${l}</option>`).join("")}</select></div>
      <div class="field" id="dm-sel-row" hidden><label for="dm-sel">Seller</label><select class="input" id="dm-sel"><option value="">Choose a seller</option>${sellers.map((s) => `<option value="${s.employee_id}">${s.name}</option>`).join("")}</select></div>
      <div class="field"><label for="dm-prod">Product</label><select class="input" id="dm-prod"><option value="">Choose a product</option></select><div class="muted text-sm" id="dm-left" role="status"></div></div>
      <div class="field"><label for="dm-qty">Damaged pieces</label><input class="input" id="dm-qty" inputmode="numeric" maxlength="6"></div>
      <div class="field"><label for="dm-reason">Reason</label><select class="input" id="dm-reason">${["Broken", "Expired", "Leaked or water damage", "Returned damaged", "Faulty", "Other"].map((r) => `<option>${r}</option>`).join("")}</select></div>
      <div class="field"><label for="dm-date">Day</label><input type="date" class="input" id="dm-date" value="${today()}" max="${today()}"></div>
      <div class="field"><label for="dm-note">Note (optional)</label><input class="input" id="dm-note" maxlength="200"></div>`,
    foot: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="dm-save">${icon("check")} Save</button>`,
  });
  const P = dr.panel, kind = () => $("#dm-kind", P).value;
  let items = [];
  const load = async () => {
    const k = kind(), emp = $("#dm-sel", P).value;
    $("#dm-sel-row", P).hidden = k !== "seller";
    $("#dm-prod", P).innerHTML = `<option value="">Choose a product</option>`; $("#dm-left", P).textContent = "";
    if (k === "seller" && !emp) return;
    items = await get("/api/damaged/held" + qs({ kind: k, hub, employee_id: emp, date: $("#dm-date", P).value }));
    $("#dm-prod", P).innerHTML = `<option value="">${items.length ? "Choose a product" : "Nothing is held there"}</option>` + items.map((p) => `<option value="${p.id}">${p.name}</option>`).join("");
  };
  $("#dm-kind", P).onchange = load; $("#dm-sel", P).onchange = load; $("#dm-date", P).onchange = load;
  $("#dm-prod", P).onchange = () => { const p = items.find((x) => String(x.id) === $("#dm-prod", P).value); $("#dm-left", P).textContent = p ? `${p.left} pieces held there` : ""; };
  load();
  $("#dm-save", P).onclick = (e) => busy(e.currentTarget, async () => {
    await post("/api/damaged", { kind: kind(), hub: kind() === "hub" ? hub : undefined, employee_id: $("#dm-sel", P).value, product_id: $("#dm-prod", P).value, qty: $("#dm-qty", P).value.replace(/,/g, ""),
      reason: $("#dm-reason", P).value, date: $("#dm-date", P).value, note: $("#dm-note", P).value });
    toast("Damaged stock recorded"); dr.close(); done();
  });
}
