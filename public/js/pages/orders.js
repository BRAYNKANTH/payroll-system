// Shop orders: what customers ordered on the public shop (wec.lk). The office phones the customer to confirm, then marks the order delivered.
import { get, put } from "../api.js";
import { refreshOrders } from "../app.js";
import { $, $$, html, esc, icon, rs, dateTime, toast, busy, confirmDialog, emptyState, drawer, parseAmount } from "../ui.js";

const TABS = [["new", "New"], ["confirmed", "Confirmed"], ["delivered", "Delivered"], ["cancelled", "Cancelled"], ["all", "All"]];
const LOOK = { new: ["amber", "New"], confirmed: ["blue", "Confirmed"], delivered: ["green", "Delivered"], cancelled: ["red", "Cancelled"] };
// What can be done next from each status: [new status, button label, style].
const NEXT = {
  new: [["confirmed", "Confirm order", "primary"], ["cancelled", "Cancel", "danger-ghost"]],
  confirmed: [["delivered", "Mark delivered", "primary"], ["cancelled", "Cancel", "danger-ghost"]],
  delivered: [],
  cancelled: [["new", "Put back as new", ""]],
};

export default {
  filters: false, // no use for the hub and month bar here
  title: "Shop orders",
  async render(ctx) {
    const { el } = ctx;
    let tab = ctx.tab || "new";
    let counts = await get("/api/orders/counts");
    const label = ([k, l]) => { const n = k === "all" ? Object.values(counts).reduce((a, b) => a + b, 0) : counts[k]; return n ? `${l} (${n})` : l; };

    el.innerHTML = html`
      <div class="page-head"><div><h1>Shop orders</h1><p>Orders customers place on the public shop. Phone the customer to confirm, then mark the order delivered. Customers pay in cash on delivery. <a href="/shop" target="_blank" rel="noopener">Open the shop</a></p></div>
        <div class="actions"><a class="btn" href="/shop" target="_blank" rel="noopener">${icon("eye")} View shop as a customer</a></div></div>
      <div class="tabs" id="otabs">${TABS.map((t) => html`<button type="button" data-s="${t[0]}" class="${t[0] === tab ? "on" : ""}">${label(t)}</button>`)}</div>
      <div id="pane" class="order-list"></div>`;

    const pane = $("#pane", el);
    let rows = [];
    const draw = async () => {
      rows = await get(`/api/orders?status=${tab}`);
      pane.innerHTML = rows.length ? rows.map((o) => html`
        <article class="card order-card" data-id="${o.id}">
          <div class="order-top">
            <div><b class="order-no">${o.order_no}</b> <span class="muted">${dateTime(o.created_at)}</span></div>
            <span class="badge ${LOOK[o.status][0]}">${LOOK[o.status][1]}</span>
          </div>
          <div class="order-grid">
            <div>
              <div><b>${o.customer_name}</b> ${o.has_account ? html`<span class="badge blue" title="Ordered while signed in to a customer account">Account</span>` : html`<span class="badge" title="Ordered without an account">Guest</span>`}</div>
              <div><a href="tel:${o.phone}">${o.phone}</a> <span class="muted">(tap to call)</span></div>
              <div>${o.address}${o.district ? html`, ${o.district}` : ""}</div>
              ${o.note ? html`<div class="order-note"><span class="muted">Customer note:</span> ${o.note}</div>` : ""}
              ${o.staff_note ? html`<div class="order-note"><span class="muted">Office note:</span> ${o.staff_note}</div>` : ""}
            </div>
            <ul class="order-lines" role="list">${o.items.map((l) => html`<li><span>${l.qty} × ${l.name}</span><span>${rs(l.price * l.qty)}</span></li>`)}
              <li class="order-total"><span>Total (cash on delivery)</span><b>${rs(o.total)}</b></li></ul>
          </div>
          <div class="order-actions">${o.status === "new" || o.status === "confirmed" ? html`<button type="button" class="btn" data-edit>Edit order</button>` : ""}${NEXT[o.status].map(([to, label, cls]) => html`<button type="button" class="btn ${cls}" data-to="${to}">${label}</button>`)}</div>
        </article>`).toString()
        : emptyState(tab === "new" ? "No new orders" : "No orders here", tab === "new" ? "New orders from the shop appear here." : "", "bag").toString();
    };

    $("#otabs", el).addEventListener("click", async (e) => {
      const b = e.target.closest("button[data-s]"); if (!b) return;
      tab = b.dataset.s;
      $$("#otabs button", el).forEach((x) => x.classList.toggle("on", x === b));
      await draw();
    });
    // Editing an open order: the customer's details, and the lines (quantity, price, remove, add a product). The total follows as you type.
    async function editOrder(o) {
      const cat = (await get("/api/shop/catalog")).products;
      const canLines = o.items.every((l) => l.product_id); // a line whose product was deleted cannot be rewritten
      let lines = o.items.map((l) => ({ product_id: l.product_id, name: l.name, qty: l.qty, price: l.price }));
      const d = drawer({
        title: `Edit ${o.order_no}`,
        body: html`<form id="eo" class="form-grid" autocomplete="off" novalidate>
          <div class="field"><label for="eo-name">Customer name</label><input class="input" id="eo-name" name="customer_name" value="${o.customer_name}" required></div>
          <div class="field"><label for="eo-phone">Phone</label><input class="input" id="eo-phone" name="phone" inputmode="tel" value="${o.phone}" required></div>
          <div class="field full"><label for="eo-addr">Delivery address</label><textarea class="input" id="eo-addr" name="address" rows="2" required>${o.address}</textarea></div>
          <div class="field"><label for="eo-dist">Town or district</label><input class="input" id="eo-dist" name="district" value="${o.district || ""}"></div>
          <div class="field"><label for="eo-note">Customer's note</label><input class="input" id="eo-note" name="note" maxlength="300" value="${o.note || ""}"></div>
          <div class="field full"><label for="eo-staff">Office note (the customer does not see this)</label><input class="input" id="eo-staff" name="staff_note" maxlength="300" value="${o.staff_note || ""}"></div>
          <section class="full" aria-label="Items">
            <h3 style="margin:6px 0 8px">Items</h3>
            ${canLines ? "" : html`<p class="muted">One product in this order has been removed from the system, so only the details above can be changed.</p>`}
            <div id="eo-lines"></div>
            ${canLines ? html`<div class="eo-add"><select class="input" id="eo-pick" aria-label="Add a product"><option value="">Add a product…</option>${cat.map((p) => html`<option value="${p.id}">${p.title || p.name} · ${rs(p.price)}</option>`)}</select></div>` : ""}
          </section>
        </form>`.toString(),
        foot: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="eo-save">Save changes</button>`,
      });
      const box = $("#eo-lines", d.panel);
      const sum = () => lines.reduce((n, l) => n + l.qty * l.price, 0);
      const showTotal = () => { const t = $("#eo-total", d.panel); if (t) t.textContent = rs(sum()); };
      const drawLines = () => {
        box.innerHTML = `<ul class="eo-list" role="list">${lines.map((l, i) => `<li data-i="${i}">
          <span class="eo-name">${esc(l.name)}</span>
          <label class="eo-f">Qty<input class="input" data-f="qty" inputmode="numeric" value="${l.qty}" ${canLines ? "" : "disabled"} aria-label="Quantity of ${esc(l.name)}"></label>
          <label class="eo-f">Price (Rs)<input class="input" data-f="price" inputmode="decimal" value="${l.price / 100}" ${canLines ? "" : "disabled"} aria-label="Price of ${esc(l.name)}"></label>
          ${canLines ? `<button type="button" class="btn sm danger-ghost" data-rm aria-label="Remove ${esc(l.name)}">Remove</button>` : ""}</li>`).join("")}</ul>
          <div class="eo-total"><span>Total (cash on delivery)</span><b id="eo-total">${rs(sum())}</b></div>`;
      };
      drawLines();
      box.addEventListener("input", (e) => {
        const li = e.target.closest("li[data-i]"); if (!li) return;
        const l = lines[Number(li.dataset.i)];
        if (e.target.dataset.f === "qty") l.qty = Math.round(Number(e.target.value) || 0);
        if (e.target.dataset.f === "price") l.price = Math.round((parseAmount(e.target.value) || 0) * 100);
        showTotal();
      });
      box.addEventListener("click", (e) => {
        const rm = e.target.closest("[data-rm]"); if (!rm) return;
        if (lines.length === 1) return toast("An order needs at least one product. To drop the order, cancel it instead");
        lines.splice(Number(rm.closest("li").dataset.i), 1); drawLines();
      });
      $("#eo-pick", d.panel)?.addEventListener("change", (e) => {
        const p = cat.find((x) => String(x.id) === e.target.value); e.target.value = "";
        if (!p) return;
        const have = lines.find((l) => l.product_id === p.id);
        if (have) have.qty += 1; else lines.push({ product_id: p.id, name: p.title || p.name, qty: 1, price: p.price });
        drawLines();
      });
      const f = $("#eo", d.panel);
      f.addEventListener("submit", (e) => e.preventDefault());
      $("#eo-save", d.panel).onclick = (e) => busy(e.currentTarget, async () => {
        if (lines.some((l) => !(l.qty >= 1 && l.qty <= 100))) return toast("Each quantity must be a whole number from 1 to 100");
        const body = { customer_name: f.customer_name.value, phone: f.phone.value, address: f.address.value, district: f.district.value, note: f.note.value, staff_note: f.staff_note.value };
        if (canLines) body.items = lines.map((l) => ({ product_id: l.product_id, qty: l.qty, price: l.price }));
        await put(`/api/orders/${o.id}/edit`, body);
        toast("Order updated");
        d.close();
        await draw();
      });
    }

    pane.addEventListener("click", (e) => {
      const edit = e.target.closest("button[data-edit]");
      if (edit) { const o = rows.find((r) => String(r.id) === edit.closest("[data-id]").dataset.id); if (o) busy(edit, () => editOrder(o)); return; }
      const b = e.target.closest("button[data-to]"); if (!b) return;
      const id = b.closest("[data-id]").dataset.id, to = b.dataset.to;
      busy(b, async () => {
        const body = { status: to };
        if (to === "cancelled") {
          const why = await confirmDialog({ title: "Cancel this order?", message: "The customer is not told automatically. Phone them if you need to.", confirmText: "Cancel order", danger: true,
            input: { label: "Reason (optional)", required: false } });
          if (why === null || why === false || why === undefined) return;
          if (String(why).trim()) body.staff_note = String(why).trim();
        }
        await put(`/api/orders/${id}`, body);
        toast(to === "confirmed" ? "Order confirmed" : to === "delivered" ? "Marked delivered" : to === "cancelled" ? "Order cancelled" : "Order put back as new");
        counts = await get("/api/orders/counts");
        $$("#otabs button", el).forEach((x) => { x.textContent = label(TABS.find((t) => t[0] === x.dataset.s)); });
        await draw();
        refreshOrders();
      });
    });
    await draw();
  },
};
