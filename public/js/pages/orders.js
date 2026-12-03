// Shop orders: what customers ordered on the public shop (wec.lk). The office phones the customer to confirm, then marks the order delivered.
import { get, put } from "../api.js";
import { refreshOrders } from "../app.js";
import { $, $$, html, rs, dateTime, toast, busy, confirmDialog, emptyState } from "../ui.js";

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
      <div class="page-head"><div><h1>Shop orders</h1><p>Orders customers place on the public shop. Phone the customer to confirm, then mark the order delivered. Customers pay in cash on delivery. <a href="/shop" target="_blank" rel="noopener">Open the shop</a></p></div></div>
      <div class="tabs" id="otabs">${TABS.map((t) => html`<button type="button" data-s="${t[0]}" class="${t[0] === tab ? "on" : ""}">${label(t)}</button>`)}</div>
      <div id="pane" class="order-list"></div>`;

    const pane = $("#pane", el);
    const draw = async () => {
      const rows = await get(`/api/orders?status=${tab}`);
      pane.innerHTML = rows.length ? rows.map((o) => html`
        <article class="card order-card" data-id="${o.id}">
          <div class="order-top">
            <div><b class="order-no">${o.order_no}</b> <span class="muted">${dateTime(o.created_at)}</span></div>
            <span class="badge ${LOOK[o.status][0]}">${LOOK[o.status][1]}</span>
          </div>
          <div class="order-grid">
            <div>
              <div><b>${o.customer_name}</b></div>
              <div><a href="tel:${o.phone}">${o.phone}</a> <span class="muted">(tap to call)</span></div>
              <div>${o.address}${o.district ? html`, ${o.district}` : ""}</div>
              ${o.note ? html`<div class="order-note"><span class="muted">Customer note:</span> ${o.note}</div>` : ""}
              ${o.staff_note ? html`<div class="order-note"><span class="muted">Office note:</span> ${o.staff_note}</div>` : ""}
            </div>
            <ul class="order-lines" role="list">${o.items.map((l) => html`<li><span>${l.qty} × ${l.name}</span><span>${rs(l.price * l.qty)}</span></li>`)}
              <li class="order-total"><span>Total (cash on delivery)</span><b>${rs(o.total)}</b></li></ul>
          </div>
          <div class="order-actions">${NEXT[o.status].map(([to, label, cls]) => html`<button type="button" class="btn ${cls}" data-to="${to}">${label}</button>`)}</div>
        </article>`).toString()
        : emptyState(tab === "new" ? "No new orders" : "No orders here", tab === "new" ? "New orders from the shop appear here." : "", "bag").toString();
    };

    $("#otabs", el).addEventListener("click", async (e) => {
      const b = e.target.closest("button[data-s]"); if (!b) return;
      tab = b.dataset.s;
      $$("#otabs button", el).forEach((x) => x.classList.toggle("on", x === b));
      await draw();
    });
    pane.addEventListener("click", (e) => {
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
