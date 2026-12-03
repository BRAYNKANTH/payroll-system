import { get, post, put, del } from "../api.js";
import { state } from "../app.js";
import { exportButtons, confirmDialog, esc, $, html, icon, money, badge, toast, busy, drawer, modal, dataTable, emptyState, pct, parseAmount } from "../ui.js";

// Of every sale the workers get a share (seller + manager, 45% at first); the company keeps the rest, and the purchase price comes out of that.
const slToday = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);
const dateText = (iso) => new Date(iso + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const shares = () => ({ seller: Number(state.settings.product_seller_share ?? 0.25), manager: Number(state.settings.product_manager_share ?? 0.2) });

// All in cents, the same split the server uses (products.economics).
function split(priceCents, costCents) {
  const s = shares();
  const seller = Math.round(priceCents * s.seller), manager = Math.round(priceCents * s.manager);
  const company = priceCents - seller - manager;
  return { seller, manager, company, profit: company - costCents, margin: priceCents ? (company - costCents) / priceCents : 0 };
}

// A shop photo is made small in the browser (about 800 px wide, JPEG) before it is saved, so phone photos of several MB are fine.
async function shrink(file) {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error(`${file.name}: choose a JPEG, PNG or WebP picture`);
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 800 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas"); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.82);
}
// Which product a picture file is for, from its name: "Shine.jpg" or "shine (1).png" is Shine. Exact match first; else the one product whose name
// the file name contains (or the other way round). If that is not one clear product, no guess is made and the person chooses.
const key = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "");
function matchProduct(fileName, rows) {
  const k = key(fileName.replace(/\.[a-z0-9]+$/i, "").replace(/\s*\(\d+\)\s*$/, ""));
  if (!k) return null;
  const exact = rows.filter((p) => key(p.name) === k);
  if (exact.length === 1) return exact[0];
  const near = rows.filter((p) => { const n = key(p.name); return n.length >= 3 && k.length >= 3 && (k.includes(n) || n.includes(k)); });
  return near.length === 1 ? near[0] : null;
}

export default {
  filters: false, // this page has no use for the hub and month bar, so it is not shown
  title: "Products & office stock",
  async render(ctx) {
    const { el } = ctx;
    const reload = () => this.render(ctx);
    const rows = await get("/api/products");
    const s = shares();
    const workers = pct(s.seller + s.manager, 0);

    el.innerHTML = html`
      <div class="page-head">
        <div><h1>Products &amp; office stock</h1><p>Add products, set prices and record stock received in the office. What the company sells. Of every sale the workers get ${workers} (${pct(s.seller, 0)} to the seller, ${pct(s.manager, 0)} to their manager). The company keeps the rest, and the purchase price comes out of that.</p></div>
        <div class="actions">${exportButtons("products")}<button class="btn" id="deleted-products">Deleted products</button><button class="btn" id="photos">${icon("upload")} Upload photos</button><button class="btn" id="import">${icon("upload")} Import from Excel</button><button class="btn primary" id="add">${icon("plus")} Add product</button></div>
      </div>
      <div class="card"><div class="card-body flush" id="list"></div></div>`;

    $("#list").innerHTML = rows.length ? dataTable({
      rows, empty: "No products yet", emptyHint: "Add products so they can be sent to hubs and sold.", onRow: (p) => open(p), rowLabel: (p) => `Edit ${p.name}`, rowAction: "Edit",
      // On a phone each product is one short line: the name, what it sells for and earns, and how many the office holds. Tap it for everything else.
      card: (p) => html`<span class="mc-main"><b>${p.name}</b><span class="mc-sub">Sells Rs ${money(p.list_price)} · profit <span class="${p.profit < 0 ? "neg" : ""}">Rs ${money(p.profit)}</span></span></span>
        <span class="mc-end"><b class="${p.office_stock < 1 ? "neg" : ""}">${p.office_stock}</b> <span class="muted">in the office</span><br>${badge(p.status)}</span>`,
      cols: [
        { key: "name", label: "Product", render: (p) => html`<b>${p.name}</b>` },
        { key: "office_stock", label: "In the office", align: "r", render: (p) => html`<b class="${p.office_stock < 1 ? "neg" : ""}">${p.office_stock}</b>` },
        { key: "list_price", label: "Selling price", align: "r", render: (p) => money(p.list_price) },
        { key: "cost_price", label: "Purchase price", align: "r", render: (p) => money(p.cost_price) },
        { key: "workers_share", label: `Workers ${workers}`, align: "r", render: (p) => money(p.workers_share) },
        { key: "company_share", label: "Company keeps", align: "r", render: (p) => money(p.company_share) },
        { key: "profit", label: "Profit per unit", align: "r", render: (p) => html`<b class="${p.profit < 0 ? "neg" : ""}">${money(p.profit)}</b>` },
        { key: "margin", label: "Of the price", align: "r", render: (p) => html`<span class="${p.profit < 0 ? "neg" : ""}">${pct(p.margin, 1)}</span>` },
        { key: "status", label: "Status", render: (p) => badge(p.status) },
        { key: "in_shop", label: "In the shop", render: (p) => html`${p.status === "active" && p.in_shop ? badge("green", "Shown") : badge("plain", "Hidden")} <span class="muted text-sm">${p.has_image ? "photo" : "no photo"}</span>` },
        // Small buttons: add stock to this product, or delete it. They sit inside the row but do not open the edit panel.
        { key: "", label: "", sort: false, render: (p) => html`<span class="row-tools"><button type="button" class="btn sm" data-add-stock="${p.id}" aria-label="Add stock to ${p.name}">${icon("plus")} Stock</button>
          <button type="button" class="btn sm danger-ghost" data-del-product="${p.id}" aria-label="Delete ${p.name}">${icon("trash")}</button></span>` },
      ],
    }).toString() : emptyState("No products yet", "Add each product with its selling price and the price the company pays to buy it. The profit is worked out for you.", "box").toString();

    // Deleting asks first. The server refuses a product that was already sent to a hub, given to a seller or sold; make it Inactive instead.
    const remove = async (p, after) => {
      const u = await get(`/api/products/${p.id}/usage`);
      if (!u.used) {
        if (!(await confirmDialog({ title: `Delete ${p.name}?`, message: `${esc(p.name)} will be removed from the product list${u.office_left ? ` with its ${u.office_left} pieces in the office` : ""}. This cannot be undone.`, confirmText: "Delete", danger: true }))) return;
        await del(`/api/products/${p.id}`);
      } else {
        // In use: say exactly what goes, and make the admin type the name before it is removed.
        const li = (t) => `<li>${t}</li>`;
        const parts = [u.office_left ? li(`<b>${u.office_left}</b> pieces in the office`) : "", ...u.hubs.map((h) => li(`<b>${esc(h.name || h.code)}</b>: ${h.sent} sent, ${h.in_hub} still in the hub, ${h.given} given to sellers`)),
          u.sale_lines ? li(`<b>${u.sale_lines}</b> sales lines (${u.sold_pieces} pieces sold) listed by product`) : "", u.damaged ? li(`<b>${u.damaged}</b> damaged pieces recorded`) : "", u.week_counts ? li(`<b>${u.week_counts}</b> weekly stock counts`) : ""].join("");
        const typed = await confirmDialog({ title: `Delete ${p.name} and its stock?`, danger: true, confirmText: "Delete everything",
          message: `<b>Warning:</b> ${esc(p.name)} has stock data. If you delete it, <b>all of its stock data in every hub will be removed</b> (a saved copy stays in <b>Deleted products</b> so the admin can restore it):<ul style="margin:8px 0 8px 18px">${parts}</ul>The daily sheet totals of sellers stay. To keep the history, set the product to Inactive instead.`,
          input: { label: `Type the product name (${p.name}) to confirm`, required: true } });
        if (!typed) return;
        if (typed.trim().toLowerCase() !== p.name.trim().toLowerCase()) { toast("The name did not match, so nothing was deleted", "warn"); return; }
        await del(`/api/products/${p.id}?force=1`);
        toast(`${p.name} deleted. It can be restored from Deleted products.`);
      }
      toast(`${p.name} deleted`);
      after?.();
      await reload();
    };
    // A product deleted together with its stock is kept whole: it can be restored with every stock and sales row it had.
    $("#deleted-products").onclick = async () => {
      const rows = await get("/api/deleted-products");
      const dr = drawer({ title: "Deleted products", body: rows.length ? `<p class="muted" style="margin:0 0 12px">A product deleted with its stock is kept. Restore brings back the product and all its stock and sales detail.</p>
        <ul class="till-lines" role="list" style="margin:0">${rows.map((r) => `<li><div class="tl-main"><b>${esc(r.name)}</b><span class="muted">Deleted ${esc(r.deleted_at.slice(0, 10))} by ${esc(r.deleted_by)}${r.restored_at ? " · restored " + esc(r.restored_at.slice(0, 10)) : ""}</span></div><span></span>
          ${r.restored_at ? "" : `<button type="button" class="btn sm" data-restore-product="${r.id}">Restore</button>`}</li>`).join("")}</ul>`
        : `<p class="muted">No products have been deleted with their stock.</p>`, foot: `<button class="btn" data-close>Close</button>` });
      dr.panel.addEventListener("click", (e) => {
        const b = e.target.closest("[data-restore-product]"); if (!b) return;
        busy(b, async () => { const r = await post(`/api/deleted-products/${b.dataset.restoreProduct}/restore`); toast(`${r.name} restored with its stock and sales`); dr.close(); await reload(); });
      });
    };
    $("#list").addEventListener("click", (e) => {
      const a = e.target.closest("[data-add-stock]"), x = e.target.closest("[data-del-product]");
      if (a) { const p = rows.find((r) => String(r.id) === a.dataset.addStock); if (p) { open(p); setTimeout(() => { const q = $("#os-qty"); q?.scrollIntoView({ block: "center" }); q?.focus(); }, 60); } }
      if (x) busy(x, () => remove(rows.find((r) => String(r.id) === x.dataset.delProduct)));
    });

    function open(p) {
      const d = drawer({
        title: p ? `Edit ${p.name}` : "Add product",
        body: html`<form id="pf" class="form-grid pform" autocomplete="off" novalidate>
          <div class="field full"><label for="pf-name">Product name <span class="req">*</span></label><input class="input" id="pf-name" name="name" value="${p?.name || ""}" required></div>
          <div class="field"><label for="pf-cost">Purchase price (Rs) <span class="req">*</span></label><input class="input" id="pf-cost" name="cost_price" inputmode="decimal" value="${p ? p.cost_price / 100 : ""}" required aria-describedby="pf-cost-h">
            <span class="hint" id="pf-cost-h">What the company pays to buy one.</span></div>
          <div class="field"><label for="pf-price">Selling price (Rs) <span class="req">*</span></label><input class="input" id="pf-price" name="list_price" inputmode="decimal" value="${p ? p.list_price / 100 : ""}" required aria-describedby="pf-price-h">
            <span class="hint" id="pf-price-h">What the seller sells it for.</span></div>
          ${p ? "" : html`<div class="field full"><label for="pf-open">Starting stock in the office (optional)</label><input class="input" id="pf-open" name="open_qty" inputmode="numeric" maxlength="7" placeholder="0"><span class="hint">How many pieces you have now. Today's date is used. You can add more later by editing the product.</span></div>`}
          ${p ? html`<div class="field full"><label for="pf-status">Status</label><select class="input" id="pf-status" name="status"><option value="active">Active</option><option value="inactive" ${p.status === "inactive" ? "selected" : ""}>Inactive</option></select></div>` : ""}
          ${p ? html`<section class="ostock full" aria-label="Stock in the office">
            <h3>Stock in the office <span class="ostock-now"><b id="os-left">…</b> now</span></h3>
            <div class="ostock-form">
              <div class="field"><label for="os-date">Date</label><input class="input" type="date" id="os-date" value="${slToday()}" max="${slToday()}"></div>
              <div class="field"><label for="os-qty">Pieces added</label><input class="input" id="os-qty" inputmode="numeric" maxlength="7" placeholder="0"></div>
              <div class="field full"><label for="os-note">Note (optional)</label><input class="input" id="os-note" maxlength="200" placeholder="For example: delivery from the supplier"></div>
              <div class="full"><button type="button" class="btn primary" id="os-add">${icon("plus")} Add stock</button></div>
            </div>
            <ul class="os-list" id="os-list" aria-label="Latest stock added"></ul>
          </section>` : ""}
          <section class="shop-box full" aria-label="Public shop">
            <h3>In the public shop</h3>
            <label class="check"><input type="checkbox" name="in_shop" ${!p || p.in_shop ? "checked" : ""}> Show this product in the shop (only while its status is Active)</label>
            <div class="field"><label for="pf-desc">Short description (optional)</label><textarea class="input" id="pf-desc" name="description" rows="2" maxlength="400" placeholder="What the customer should know, for example size or pack">${p?.description || ""}</textarea></div>
            ${p ? html`<div class="shop-photo"><div id="ph-box"></div>
              <div><input type="file" id="ph-file" accept="image/jpeg,image/png,image/webp" class="sr-only"><button type="button" class="btn sm" id="ph-pick">${icon("upload")} Choose photo</button>
              <button type="button" class="btn sm danger-ghost" id="ph-del" ${p.has_image ? "" : "hidden"}>Remove photo</button>
              <div class="hint" id="ph-hint">A clear picture of the product. It is made small automatically.</div></div></div>` : html`<div class="hint">Add a photo after saving the product.</div>`}
          </section>
          <section class="pprev full" aria-label="Profit preview" aria-live="polite">
            <h3>Profit preview</h3>
            <dl>
              <div><dt>Purchase price</dt><dd data-v="cost">—</dd></div>
              <div><dt>Selling price</dt><dd data-v="price">—</dd></div>
              <div><dt>Workers ${workers}</dt><dd data-v="workers">—</dd><dd class="sub" data-v="split">seller ${pct(s.seller, 0)} · manager ${pct(s.manager, 0)}</dd></div>
              <div><dt>Company keeps</dt><dd data-v="company">—</dd></div>
              <div class="total"><dt>Profit per unit</dt><dd data-v="profit">—</dd><dd class="sub" data-v="margin">&nbsp;</dd></div>
            </dl>
            <div class="alert warn" data-v="loss" hidden>${icon("alert")}<div>The purchase price is more than the company keeps after the workers' share, so every unit sold makes a loss.</div></div>
          </section>
        </form>`.toString(),
        foot: `${p ? `<button class="btn danger" id="pf-del" style="margin-right:auto">${icon("trash")} Delete</button>` : ""}<button class="btn" data-close>Cancel</button><button class="btn primary" id="pf-save">${p ? "Save" : "Add product"}</button>`,
      });
      if (p) $("#pf-del", d.panel).onclick = (e) => busy(e.currentTarget, () => remove(p, () => d.close()));
      const f = $("#pf", d.panel);
      f.addEventListener("submit", (e) => e.preventDefault()); // Enter in a box must not reload the page
      const out = (k) => $(`[data-v="${k}"]`, d.panel);
      const rs = (c) => `Rs ${money(c)}`;
      // The numbers change as you type. Until a price is typed they stay blank.
      const draw = () => {
        const priceTxt = f.list_price.value.trim(), costTxt = f.cost_price.value.trim();
        const price = Math.round((parseAmount(priceTxt) || 0) * 100), cost = Math.round((parseAmount(costTxt) || 0) * 100);
        out("cost").textContent = Number.isFinite(parseAmount(costTxt)) ? rs(cost) : "—";
        out("price").textContent = price ? rs(price) : "—";
        const x = price ? split(price, cost) : null;
        out("workers").textContent = x ? `− ${rs(x.seller + x.manager)}` : "—";
        out("split").textContent = x ? `seller ${pct(s.seller, 0)} ${rs(x.seller)} · manager ${pct(s.manager, 0)} ${rs(x.manager)}` : `seller ${pct(s.seller, 0)} · manager ${pct(s.manager, 0)}`;
        out("company").textContent = x ? rs(x.company) : "—";
        const show = x && Number.isFinite(parseAmount(costTxt));
        const pr = out("profit");
        pr.textContent = show ? rs(x.profit) : "—";
        pr.classList.toggle("neg", !!(show && x.profit < 0));
        out("margin").textContent = show ? `${pct(x.margin, 1)} of the selling price` : "\u00a0";
        out("loss").hidden = !(show && x.profit < 0);
      };
      f.addEventListener("input", draw);
      draw();
      if (p) { // stock in the office: what it holds, adding more (today's date is filled in), and the latest additions
        const drawStock = async () => {
          const h = await get(`/api/products/${p.id}/stock`);
          $("#os-left", d.panel).textContent = h.left;
          $("#os-list", d.panel).innerHTML = h.receipts.length ? h.receipts.map((r) => html`<li><span><b>+${r.qty}</b> · ${dateText(r.date)}${r.note ? html` · <span class="muted">${r.note}</span>` : ""}</span>
            <button type="button" class="btn sm" data-ed="${r.id}" data-qty="${r.qty}" data-date="${r.date}" data-note="${(r.note || "").replace(/"/g, "&quot;")}" aria-label="Edit ${r.qty} added on ${dateText(r.date)}">Edit</button>
            <button type="button" class="mc-x" data-rm="${r.id}" aria-label="Remove ${r.qty} added on ${dateText(r.date)}">${icon("x")}</button></li>`).join("") : `<li class="muted">Nothing added yet.</li>`;
        };
        drawStock();
        const add = () => busy($("#os-add", d.panel), async () => {
          const qty = $("#os-qty", d.panel);
          if (!/^[0-9,]+$/.test(qty.value.trim()) || Number(qty.value.replace(/,/g, "")) < 1) { qty.setAttribute("aria-invalid", "true"); qty.focus(); throw new Error("Enter how many pieces were added, for example 100"); }
          qty.removeAttribute("aria-invalid");
          await post(`/api/products/${p.id}/stock`, { qty: qty.value, date: $("#os-date", d.panel).value, note: $("#os-note", d.panel).value });
          toast(`Stock added to ${p.name}`);
          qty.value = ""; $("#os-note", d.panel).value = "";
          await drawStock();
          await reload();
        });
        $("#os-add", d.panel).onclick = add;
        $("#os-qty", d.panel).addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); add(); } });
        $("#os-list", d.panel).addEventListener("click", (e) => {
          const b = e.target.closest("[data-ed]"); if (!b) return;
          const m = modal({ title: "Edit stock line", body: `<p class="muted" style="margin:0 0 12px">Change the pieces if the wrong number was added. The office cannot be left with fewer than it already sent to hubs.</p>
            <div class="field"><label for="es-qty">Pieces added</label><input class="input" id="es-qty" inputmode="numeric" maxlength="7" value="${b.dataset.qty}"></div>
            <div class="field"><label for="es-date">Day</label><input type="date" class="input" id="es-date" value="${b.dataset.date}" max="${new Date().toISOString().slice(0, 10)}"></div>
            <div class="field"><label for="es-note">Note</label><input class="input" id="es-note" maxlength="200" value="${b.dataset.note}"></div>`,
            foot: `<button class="btn" data-close>Cancel</button><button class="btn primary" id="es-save">${icon("check")} Save</button>` });
          $("#es-save", m.panel).onclick = (ev) => busy(ev.currentTarget, async () => {
            await put(`/api/product-stock/${b.dataset.ed}`, { qty: $("#es-qty", m.panel).value, date: $("#es-date", m.panel).value, note: $("#es-note", m.panel).value });
            toast("Stock line updated"); m.close(); await drawStock(); await reload();
          });
        });
        $("#os-list", d.panel).onclick = (e) => busy(e.target.closest("[data-rm]") || e.target, async () => {
          const b = e.target.closest("[data-rm]"); if (!b) return;
          await del(`/api/product-stock/${b.dataset.rm}`);
          toast("Stock line removed");
          await drawStock();
          await reload();
        });
      }
      if (p) { // the photo: shrunk in the browser to about 800 px, then saved at once (it does not wait for Save)
        const box = $("#ph-box", d.panel), delBtn = $("#ph-del", d.panel);
        const showPhoto = (on) => { box.innerHTML = on ? `<img src="/api/shop/image/${p.id}?t=${Date.now()}" alt="Photo of ${esc(p.name)}" class="shop-photo-img">` : `<div class="ph">No photo</div>`; delBtn.hidden = !on; };
        showPhoto(p.has_image && p.status === "active" && p.in_shop);
        if (p.has_image && !(p.status === "active" && p.in_shop)) { box.innerHTML = `<div class="ph">Photo saved<br>(hidden)</div>`; delBtn.hidden = false; }
        $("#ph-pick", d.panel).onclick = () => $("#ph-file", d.panel).click();
        $("#ph-file", d.panel).onchange = (ev) => busy($("#ph-pick", d.panel), async () => {
          const file = ev.target.files[0]; ev.target.value = "";
          if (!file) return;
          if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error("Choose a JPEG, PNG or WebP picture");
          await put(`/api/products/${p.id}/image`, { data: await shrink(file) });
          p.has_image = true;
          if (p.status === "active" && p.in_shop) showPhoto(true); else { box.innerHTML = `<div class="ph">Photo saved<br>(hidden)</div>`; delBtn.hidden = false; }
          toast("Photo saved");
        });
        delBtn.onclick = (ev) => busy(ev.currentTarget, async () => { await del(`/api/products/${p.id}/image`); p.has_image = false; showPhoto(false); toast("Photo removed"); });
      }
      $("#pf-save", d.panel).onclick = (e) => busy(e.currentTarget, async () => {
        const bad = (el, msg) => { el.setAttribute("aria-invalid", "true"); el.focus(); throw new Error(msg); };
        if (!f.name.value.trim()) bad(f.name, "Enter the product's name");
        if (!(parseAmount(f.cost_price.value) >= 0) || !f.cost_price.value.trim()) bad(f.cost_price, "Enter the purchase price, for example 300");
        if (!(parseAmount(f.list_price.value) > 0)) bad(f.list_price, "Enter the selling price, for example 850");
        const v = Object.fromEntries(new FormData(f));
        v.in_shop = f.in_shop.checked;
        const open = Number(String(v.open_qty || "").replace(/,/g, ""));
        if (!p && v.open_qty && (!Number.isInteger(open) || open < 0)) bad(f.open_qty, "Starting stock must be a whole number, or leave it empty");
        delete v.open_qty;
        if (p) await put(`/api/products/${p.id}`, v);
        else {
          const made = await post("/api/products", v);
          if (v.description || !v.in_shop) await put(`/api/products/${made.id}`, { description: v.description, in_shop: v.in_shop });
          if (open > 0) await post(`/api/products/${made.id}/stock`, { qty: open, note: "Starting stock" });
        }
        toast(p ? "Product updated" : `${v.name} added`);
        d.close();
        await reload();
      });
    }
    $("#add").onclick = () => open(null);

    // ---------------------------------------------------------------- bulk upload from an Excel or CSV file
    // 1. download the sample template and fill it in   2. choose the file: every row is checked and shown   3. import (only when no row has an error)
    const base64 = (buf) => { let s = ""; const bytes = new Uint8Array(buf); for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); };
    const ACTION = { new: ["green", "New"], update: ["amber", "Update"], same: ["plain", "No change"], skip: ["plain", "Ignored"], error: ["red", "Error"] };
    // ---------------------------------------------------------------- many shop photos at once
    // Choose the picture files; each is matched to a product by its file name, the match can be changed, and nothing is saved until Save.
    $("#photos").onclick = () => {
      const without = rows.filter((p) => !p.has_image).length;
      const d = drawer({
        title: "Upload product photos",
        body: html`<p class="muted" style="margin:0 0 12px">Name each picture after its product, for example <b>Shine.jpg</b>, then choose all the pictures together. Each one is matched to a product below; change any that are wrong. Nothing is saved until you press Save. ${without ? `${without} of ${rows.length} products have no photo yet.` : "Every product has a photo."}</p>
          <input type="file" id="ph-many" class="input" accept="image/jpeg,image/png,image/webp" multiple style="max-width:420px;padding-top:6px" aria-label="Choose the product pictures">
          <ul class="till-lines" role="list" id="ph-list" style="margin:14px 0 0"></ul>`.toString(),
        foot: `<button class="btn" data-close>Close</button><button class="btn primary" id="ph-save" disabled>Save photos</button>`,
      });
      const list = $("#ph-list", d.panel), save = $("#ph-save", d.panel);
      let files = [];
      const options = (sel) => `<option value="">Do not save this one</option>${rows.map((p) => `<option value="${p.id}" ${String(sel?.id) === String(p.id) ? "selected" : ""}>${esc(p.name)}${p.has_image ? " (has a photo)" : ""}</option>`).join("")}`;
      const count = () => { const n = [...list.querySelectorAll("select")].filter((s) => s.value).length; save.disabled = !n; save.textContent = n ? `Save ${n} ${n === 1 ? "photo" : "photos"}` : "Save photos"; };
      $("#ph-many", d.panel).onchange = (e) => {
        files = [...e.target.files];
        list.innerHTML = files.map((f, i) => `<li><img src="${URL.createObjectURL(f)}" alt="" width="48" height="48" style="object-fit:cover;border-radius:8px"><div class="tl-main"><b>${esc(f.name)}</b><select class="input sm" data-i="${i}" aria-label="Product for ${esc(f.name)}">${options(matchProduct(f.name, rows))}</select></div></li>`).join("");
        list.addEventListener("change", count);
        count();
      };
      save.onclick = (e) => busy(e.currentTarget, async () => {
        const jobs = [...list.querySelectorAll("select")].filter((s) => s.value).map((s) => ({ file: files[Number(s.dataset.i)], id: s.value }));
        let ok = 0; const failed = [];
        for (const j of jobs) {
          save.textContent = `Saving ${ok + failed.length + 1} of ${jobs.length}…`;
          try { await put(`/api/products/${j.id}/image`, { data: await shrink(j.file) }); ok++; } catch (err) { failed.push(`${j.file.name}: ${err.message}`); }
        }
        if (failed.length) toast(`${ok} saved. ${failed.length} failed: ${failed.join("; ")}`, "warn"); else toast(`${ok} ${ok === 1 ? "photo" : "photos"} saved. They show in the shop now.`);
        d.close();
        await reload();
      });
    };

    $("#import").onclick = () => {
      const d = drawer({
        title: "Import products from Excel",
        body: html`<ol class="imp-steps">
            <li><b>Download the sample file</b> and fill it in: one product per row. <a href="/api/products/template.xlsx" download>Excel template</a> · <a href="/api/products/template.csv" download>CSV template</a>
              <div class="muted">Columns: product name, selling price, purchase price, pieces to add to the office stock (optional), status (optional). Prices are in rupees. A product that already exists (same name) gets the new prices, and its pieces are added as a delivery. Rows starting with "Example:" are ignored.</div></li>
            <li><b>Choose your file</b> (.xlsx or .csv). Every row is checked first and nothing changes yet.
              <div class="mt-2"><input type="file" id="imp-file" class="input" accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" style="max-width:380px;padding-top:6px" aria-label="Choose the Excel or CSV file"></div></li>
            <li><b>Check the list</b> below, then press Import.</li></ol>
          <div id="imp-out" aria-live="polite"></div>`.toString(),
        foot: `<button class="btn" data-close>Close</button><button class="btn primary" id="imp-go" disabled>Import</button>`,
      });
      let file = null, last = null;
      const out = $("#imp-out", d.panel), go = $("#imp-go", d.panel);
      const send = async (commit) => post("/api/products/import", { filename: file.name, data: base64(await file.arrayBuffer()), commit });
      $("#imp-file", d.panel).onchange = async (e) => {
        file = e.target.files[0]; last = null; go.disabled = true;
        if (!file) { out.innerHTML = ""; return; }
        out.innerHTML = `<p class="muted">Checking ${esc(file.name)}…</p>`;
        try { last = await send(false); } catch (err) { out.innerHTML = html`<div class="alert err" role="alert">${icon("alert")}<div>${err.message}</div></div>`.toString(); return; }
        const c = last.counts, rows = last.rows.slice(0, 400);
        const doable = c.new + c.update;
        out.innerHTML = html`<div class="imp-sum">${badge("green", `${c.new} new`)} ${badge("amber", `${c.update} to update`)} ${c.same ? badge("plain", `${c.same} no change`) : ""} ${c.skip ? badge("plain", `${c.skip} ignored`) : ""} ${c.error ? badge("red", `${c.error} with errors`) : ""}</div>
          ${c.error ? html`<div class="alert err" role="alert">${icon("alert")}<div><b>${c.error} ${c.error === 1 ? "row has" : "rows have"} an error.</b> Fix them in your file and choose it again. Nothing is imported until every row is right.</div></div>` : ""}
          <div class="table-wrap imp-table" tabindex="0" role="region" aria-label="What the import will do"><table class="table"><thead><tr><th scope="col">Row</th><th scope="col">Product</th><th scope="col" class="r">Selling</th><th scope="col" class="r">Purchase</th><th scope="col" class="r">Pieces</th><th scope="col">What happens</th></tr></thead>
            <tbody>${rows.map((r) => html`<tr class="${r.action === "error" ? "error" : ""}"><td>${r.line}</td><td><b>${r.name || "—"}</b></td><td class="r">${r.selling === null || r.selling === undefined ? "—" : money(Math.round(r.selling * 100))}</td><td class="r">${r.purchase === null || r.purchase === undefined ? "—" : money(Math.round(r.purchase * 100))}</td><td class="r">${r.stock || "—"}</td>
              <td>${badge(...ACTION[r.action])}${r.message ? html`<div class="${r.action === "error" ? "neg" : "muted"} text-sm">${r.message}</div>` : ""}</td></tr>`)}</tbody></table></div>
          ${last.rows.length > rows.length ? html`<p class="muted">Showing the first ${rows.length} of ${last.rows.length} rows. All are imported.</p>` : ""}`.toString();
        go.disabled = c.error > 0 || doable === 0;
        go.textContent = doable ? `Import ${doable} ${doable === 1 ? "product" : "products"}` : "Nothing to import";
      };
      go.onclick = (e) => busy(e.currentTarget, async () => {
        const r = await send(true);
        toast(`${r.created} added, ${r.updated} updated${r.stock_added ? `, ${r.stock_added} pieces added to the office stock` : ""}`);
        d.close();
        await reload();
      });
    };
  },
};
