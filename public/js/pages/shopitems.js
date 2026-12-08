// Shop products: the catalogue of what wec.lk sells to the public. It is its own list: the products the distributors sell (Products) never
// appear in the shop, and nothing here appears in the payroll. An item has a name, a category, a picture and one or more choices (a size or a
// colour), each with its own cost and selling price. The selling price is worked out from the cost at the shop's margin, and can be changed.
import { get, post, put, del } from "../api.js";
import { $, html, raw, esc, toast, busy, confirmDialog, drawer, dataTable, badge, icon, parseAmount } from "../ui.js";

// A photo is made small in the browser (about 800 px wide, JPEG) before it is saved, so phone photos of several MB are fine.
async function shrink(file) {
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) throw new Error(`${file.name}: choose a JPEG, PNG or WebP picture`);
  const bmp = await createImageBitmap(file);
  const k = Math.min(1, 800 / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas"); c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0, c.width, c.height);
  return c.toDataURL("image/jpeg", 0.82);
}
// Which item a picture file is for, from its name: "dish-rack.jpg" is Dish Rack. An exact match first; else the one item whose name the file name
// contains (or the other way round). If that is not one clear item, no guess is made and the person chooses.
const key = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "");
function matchItem(fileName, rows) {
  const k = key(fileName.replace(/\.[a-z0-9]+$/i, "").replace(/\s*\(\d+\)\s*$/, ""));
  if (!k) return null;
  const exact = rows.filter((i) => key(i.name) === k);
  if (exact.length === 1) return exact[0];
  const near = rows.filter((i) => { const n = key(i.name); return n.length >= 3 && k.length >= 3 && (k.includes(n) || n.includes(k)); });
  return near.length === 1 ? near[0] : null;
}
// The same rule the server uses (shopcatalog.sellingPrice): the cost plus the margin on top of it, up to the next Rs 10. Whole rupees in, whole rupees out.
function priceFor(costRs, margin) {
  const c = Math.round(Number(costRs) * 100), m = Math.round(margin * 10);
  if (!(c > 0) || !(m >= 0 && m <= 10000)) return null;
  return Math.ceil(Math.ceil((c * (1000 + m)) / 1000) / 1000) * 10;
}
const rupees = (c) => "Rs " + (c / 100).toLocaleString("en-US", { maximumFractionDigits: 2 });
const priced = (i) => i.variants.some((v) => v.price != null);
const range = (vs) => { const p = vs.filter((v) => v.price != null).map((v) => v.price); if (!p.length) return "No price yet"; const lo = Math.min(...p), hi = Math.max(...p); return lo === hi ? rupees(lo) : `${rupees(lo)} – ${rupees(hi)}`; };

export default {
  filters: false,
  title: "Shop products",
  async render(ctx) {
    const { el } = ctx;
    let data = await get("/api/shop-items");
    let rows = data.items, margin = data.margin;
    let q = "", catFilter = "";
    const reload = async () => { data = await get("/api/shop-items"); rows = data.items; margin = data.margin; draw(); };

    el.innerHTML = html`
      <div class="page-head"><div><h1>Shop products</h1><p>What wec.lk sells to the public. This list is separate from the products the distributors sell. The selling price is the cost plus a <b id="mg">${margin}%</b> margin, rounded up to the next Rs 10, and you can change any price. <a href="/shop" target="_blank" rel="noopener">Open the shop</a></p></div>
        <div class="actions"><a class="btn" href="/shop" target="_blank" rel="noopener">${icon("eye")} View shop as a customer</a><button class="btn" id="photos">${icon("upload")} Upload photos</button><button class="btn primary" id="add">${icon("plus")} Add product</button></div></div>
      <div class="card"><div class="card-body" style="display:flex;gap:10px;flex-wrap:wrap">
        <input class="input" id="sq" type="search" placeholder="Search products" aria-label="Search products" style="max-width:280px">
        <select class="input" id="sc" aria-label="Category" style="max-width:220px"></select></div>
        <div class="card-body flush" id="list"></div></div>`;

    // Shown in the shop, hidden by the admin, or waiting for a price (an item with no price yet is not sold)
    const state = (i) => (!priced(i) ? badge("amber", "Needs a price") : i.active ? badge("green", "Shown") : badge("plain", "Hidden"));
    const cats = () => [...new Set(rows.map((i) => i.category))].sort((a, b) => a.localeCompare(b));
    function draw() {
      const sc = $("#sc", el);
      sc.innerHTML = `<option value="">All categories (${rows.length})</option>${cats().map((c) => `<option value="${esc(c)}" ${c === catFilter ? "selected" : ""}>${esc(c)} (${rows.filter((i) => i.category === c).length})</option>`).join("")}`;
      const shown = rows.filter((i) => (!catFilter || i.category === catFilter) && (!q || (i.name + " " + i.category + " " + i.variants.map((v) => v.label).join(" ")).toLowerCase().includes(q.toLowerCase())));
      $("#list", el).innerHTML = rows.length ? dataTable({
        cls: "si-table", rows: shown, empty: "Nothing matches", emptyHint: "Try another word or category.", onRow: (i) => edit(i), rowLabel: (i) => `Edit ${i.name}`, rowAction: "Edit",
        card: (i) => html`<span class="mc-main"><b>${i.name}</b><span class="mc-sub">${i.category} · ${range(i.variants)}${i.variants.length > 1 ? ` · ${i.variants.length} choices` : ""}</span></span>
          <span class="mc-end">${state(i)}<br><span class="muted">${i.has_image ? "photo" : "no photo"}</span></span>`,
        cols: [
          // The sizes sit under the name, so the table keeps five columns and fits next to the menu
          { key: "name", label: "Product", render: (i) => html`<b>${i.name}</b>${i.variants.length > 1 ? html`<span class="si-sub">${i.variants.length} choices: ${i.variants.map((v) => v.label).join(", ")}</span>` : ""}` },
          { key: "category", label: "Category", render: (i) => html`<span class="si-cat">${i.category}</span>` },
          { key: "cost", label: "Cost", align: "r", sort: false, render: (i) => { const c = i.variants.filter((v) => v.cost != null).map((v) => v.cost); return html`<span class="si-num">${c.length ? (Math.min(...c) === Math.max(...c) ? rupees(c[0]) : `${rupees(Math.min(...c))} – ${rupees(Math.max(...c))}`) : "—"}</span>`; } },
          { key: "price", label: "Selling price", align: "r", sort: false, render: (i) => html`<b class="si-num ${priced(i) ? "" : "muted"}">${range(i.variants)}</b>` },
          { key: "active", label: "In the shop", render: (i) => html`${state(i)}<span class="si-sub">${i.has_image ? "has a photo" : "no photo"}</span>` },
        ],
      }) : html`<div class="empty"><h4>No shop products yet</h4><p class="empty-hint">Add the first one, or ask for the catalogue to be loaded from the Excel sheet.</p></div>`;
    }
    draw();
    $("#sq", el).oninput = (e) => { q = e.target.value.trim(); draw(); };
    $("#sc", el).onchange = (e) => { catFilter = e.target.value; draw(); };

    // ---------------------------------------------------------------- add or change one item
    function edit(item) {
      const it = item ? JSON.parse(JSON.stringify(item)) : { name: "", category: "", option_name: "", description: "", active: true, has_image: false, variants: [{ label: "", cost: null, price: 0 }] };
      const vrow = (v, n) => `<li class="vrow" data-n="${n}" ${v.id ? `data-id="${v.id}"` : ""}>
        <label class="vf grow">Size / colour<input class="input" data-f="label" maxlength="40" value="${esc(v.label)}" placeholder="${n === 0 ? "Leave empty if there is no choice" : "For example Large, or Red"}"></label>
        <label class="vf">Cost (Rs)<input class="input" data-f="cost" inputmode="decimal" value="${v.cost != null ? v.cost / 100 : ""}"></label>
        <label class="vf">Selling price (Rs)<input class="input" data-f="price" inputmode="decimal" value="${v.price ? v.price / 100 : ""}" data-auto="${v.price ? "" : "1"}"></label>
        <button type="button" class="btn sm danger-ghost" data-rm aria-label="Remove this choice">Remove</button>
        <div class="vsug" aria-live="polite" hidden><span></span><button type="button" class="btn sm" data-use></button></div></li>`;
      const d = drawer({
        title: item ? `Edit ${item.name}` : "Add a shop product",
        body: html`<form id="sf" class="form-grid" autocomplete="off" novalidate>
          <div class="field full"><label for="sf-name">Product name <span class="req">*</span></label><input class="input" id="sf-name" name="name" maxlength="120" value="${it.name}" required></div>
          <div class="field"><label for="sf-cat">Category</label><input class="input" id="sf-cat" name="category" maxlength="40" list="sf-cats" value="${it.category}" placeholder="For example Kitchen"><datalist id="sf-cats">${cats().map((c) => html`<option value="${c}"></option>`)}</datalist></div>
          <div class="field"><label class="check" style="margin-top:28px"><input type="checkbox" name="active" ${it.active ? "checked" : ""}> Show in the shop</label></div>
          <div class="field full"><label for="sf-desc">Short description (optional)</label><textarea class="input" id="sf-desc" name="description" rows="2" maxlength="400">${it.description || ""}</textarea></div>
          <section class="shop-box full" aria-label="Prices">
            <h3>Prices <span class="muted text-sm">· margin ${margin}%: type the cost and the selling price fills in; you can change it. Leave both empty to price it later (it is not sold until it has a price)</span></h3>
            <p class="hint" style="margin:0">If the item comes in sizes or colours, give each its own row and name. Customers pick one with buttons. One product can have 2 choices and another 4 or more: add as many rows as it has.</p>
            <div class="field"><label for="sf-opt">What the choices are called</label><input class="input" id="sf-opt" name="option_name" maxlength="30" list="sf-opts" value="${it.option_name || ""}" placeholder="Size"><datalist id="sf-opts"><option value="Size"></option><option value="Colour"></option><option value="Length"></option><option value="Pack"></option><option value="Model"></option></datalist><span class="hint">Shown above the buttons, for example “Choose colour”. Leave empty for “Choose size / colour”.</span></div>
            <ul class="vrows" id="vrows" role="list">${raw(it.variants.map(vrow).join(""))}</ul>
            <div><button type="button" class="btn sm" id="vadd">${icon("plus")} Add a size or colour</button></div>
          </section>
          ${item ? html`<section class="shop-box full" aria-label="Picture"><h3>Picture</h3><div class="shop-photo"><div id="ph-box"></div>
            <div><input type="file" id="ph-file" accept="image/jpeg,image/png,image/webp" class="sr-only"><button type="button" class="btn sm" id="ph-pick">${icon("upload")} Choose photo</button>
            <button type="button" class="btn sm danger-ghost" id="ph-del" ${item.has_image ? "" : "hidden"}>Remove photo</button>
            <div class="hint">A clear picture of the product. It is made small automatically.</div></div></div></section>` : html`<div class="hint full">Add a picture after saving.</div>`}
        </form>`.toString(),
        foot: `${item ? `<button class="btn danger-ghost" id="sf-del" style="margin-right:auto">Delete</button>` : ""}<button class="btn" data-close>Cancel</button><button class="btn primary" id="sf-save">Save</button>`,
      });
      const p = d.panel, f = $("#sf", p), box = $("#vrows", p);
      f.addEventListener("submit", (e) => e.preventDefault());
      // Under each row: the price the margin rule suggests for that cost, with a button to take it when the price in the box is something else
      const suggest = (row) => {
        const tip = $(".vsug", row), v = priceFor(parseAmount($('[data-f="cost"]', row).value), margin);
        tip.hidden = !v;
        if (!v) return;
        const same = parseAmount($('[data-f="price"]', row).value) === v, use = $("[data-use]", tip);
        $("span", tip).textContent = `Suggested price: Rs ${v.toLocaleString("en-US")} (cost + ${margin}%)${same ? " ✓" : ""}`;
        use.hidden = same; use.textContent = `Use Rs ${v.toLocaleString("en-US")}`; use.dataset.use = String(v);
      };
      [...box.children].forEach(suggest);
      // typing a cost fills in the selling price, until the person has typed a price of their own
      box.addEventListener("input", (e) => {
        const row = e.target.closest(".vrow"); if (!row) return;
        const price = $('[data-f="price"]', row);
        if (e.target.dataset.f === "price") price.dataset.auto = "";
        if (e.target.dataset.f === "cost" && price.dataset.auto !== "") { const v = priceFor(parseAmount(e.target.value), margin); if (v) { price.value = String(v); price.dataset.auto = "1"; } }
        suggest(row);
      });
      box.addEventListener("click", (e) => {
        const use = e.target.closest("[data-use]");
        if (use) { const row = use.closest(".vrow"), price = $('[data-f="price"]', row); price.value = use.dataset.use; price.dataset.auto = "1"; suggest(row); price.focus(); return; }
        const b = e.target.closest("[data-rm]"); if (!b) return; if (box.children.length < 2) { toast("An item needs at least one price", "warn"); return; } b.closest(".vrow").remove(); });
      $("#vadd", p).onclick = () => { box.insertAdjacentHTML("beforeend", vrow({ label: "", cost: null, price: 0 }, box.children.length)); box.lastElementChild.querySelector("input").focus(); };

      if (item) { // the photo is saved at once, it does not wait for Save
        const ph = $("#ph-box", p), delBtn = $("#ph-del", p);
        const show = (on) => { ph.innerHTML = on ? `<img src="/api/shop/image/${item.id}?t=${Date.now()}" alt="Photo of ${esc(item.name)}" class="shop-photo-img">` : `<div class="ph">No photo</div>`; delBtn.hidden = !on; };
        if (item.has_image && item.active) show(true); else if (item.has_image) { ph.innerHTML = `<div class="ph">Photo saved<br>(hidden)</div>`; delBtn.hidden = false; } else show(false);
        $("#ph-pick", p).onclick = () => $("#ph-file", p).click();
        $("#ph-file", p).onchange = (ev) => busy($("#ph-pick", p), async () => {
          const file = ev.target.files[0]; ev.target.value = ""; if (!file) return;
          await put(`/api/shop-items/${item.id}/image`, { data: await shrink(file) });
          item.has_image = true; show(item.active); toast("Photo saved");
        });
        delBtn.onclick = (ev) => busy(ev.currentTarget, async () => { await del(`/api/shop-items/${item.id}/image`); item.has_image = false; show(false); toast("Photo removed"); });
        $("#sf-del", p).onclick = (ev) => busy(ev.currentTarget, async () => {
          if (!(await confirmDialog({ title: `Delete ${item.name}?`, message: `${esc(item.name)} will be removed from the shop with its prices and picture. Orders already placed keep their name and price. To only stop selling it for now, untick “Show in the shop” instead.`, confirmText: "Delete", danger: true }))) return;
          await del(`/api/shop-items/${item.id}`); toast("Product deleted"); d.close(); await reload();
        });
      }

      $("#sf-save", p).onclick = (e) => busy(e.currentTarget, async () => {
        const bad = (el, msg) => { el.setAttribute("aria-invalid", "true"); el.focus(); throw new Error(msg); };
        if (f.name.value.trim().length < 2) bad(f.name, "Enter the product's name");
        const variants = [...box.children].map((row) => {
          const g = (k) => $(`[data-f="${k}"]`, row);
          const cost = parseAmount(g("cost").value), price = parseAmount(g("price").value);
          if (cost !== null && !(cost >= 0)) bad(g("cost"), "The cost is not a number");
          if (price !== null && !(price > 0)) bad(g("price"), "The selling price is not a number");
          return { id: row.dataset.id ? Number(row.dataset.id) : undefined, label: g("label").value.trim(), cost: cost === null ? null : Math.round(cost * 100), price: price === null ? undefined : Math.round(price * 100) };
        });
        if (variants.length > 1 && variants.some((v) => !v.label)) bad($('[data-f="label"]', box), "When there is more than one choice, each needs a size or colour name");
        const body = { name: f.name.value, category: f.category.value, option_name: f.option_name.value, description: f.description.value, active: f.active.checked, variants };
        if (item) await put(`/api/shop-items/${item.id}`, body); else await post("/api/shop-items", body);
        toast(item ? "Saved" : `${body.name.trim()} added`);
        d.close(); await reload();
      });
    }
    $("#add", el).onclick = () => edit(null);

    // ---------------------------------------------------------------- many photos at once
    // Choose the picture files; each is matched to an item by its file name, the match can be changed, and nothing is saved until Save.
    $("#photos", el).onclick = () => {
      const without = rows.filter((i) => !i.has_image).length;
      const d = drawer({
        title: "Upload product photos",
        body: html`<p class="muted" style="margin:0 0 12px">Name each picture after its product, for example <b>dish-rack.jpg</b>, then choose all the pictures together. Each one is matched to a product below; change any that are wrong. Nothing is saved until you press Save. ${without ? `${without} of ${rows.length} products have no photo yet.` : "Every product has a photo."}</p>
          <input type="file" id="ph-many" class="input" accept="image/jpeg,image/png,image/webp" multiple style="max-width:420px;padding-top:6px" aria-label="Choose the product pictures">
          <ul class="till-lines" role="list" id="ph-list" style="margin:14px 0 0"></ul>`.toString(),
        foot: `<button class="btn" data-close>Close</button><button class="btn primary" id="ph-save" disabled>Save photos</button>`,
      });
      const list = $("#ph-list", d.panel), save = $("#ph-save", d.panel);
      let files = [];
      const options = (sel) => `<option value="">Do not save this one</option>${rows.map((i) => `<option value="${i.id}" ${String(sel?.id) === String(i.id) ? "selected" : ""}>${esc(i.name)}${i.has_image ? " (has a photo)" : ""}</option>`).join("")}`;
      const count = () => { const n = [...list.querySelectorAll("select")].filter((s) => s.value).length; save.disabled = !n; save.textContent = n ? `Save ${n} ${n === 1 ? "photo" : "photos"}` : "Save photos"; };
      list.addEventListener("change", count);
      $("#ph-many", d.panel).onchange = (e) => {
        files = [...e.target.files];
        list.innerHTML = files.map((fl, i) => `<li><img src="${URL.createObjectURL(fl)}" alt="" width="48" height="48" style="object-fit:cover;border-radius:8px"><div class="tl-main"><b>${esc(fl.name)}</b><select class="input sm" data-i="${i}" aria-label="Product for ${esc(fl.name)}">${options(matchItem(fl.name, rows))}</select></div></li>`).join("");
        count();
      };
      save.onclick = (e) => busy(e.currentTarget, async () => {
        const jobs = [...list.querySelectorAll("select")].filter((s) => s.value).map((s) => ({ file: files[Number(s.dataset.i)], id: s.value }));
        let ok = 0; const failed = [];
        for (const j of jobs) {
          save.textContent = `Saving ${ok + failed.length + 1} of ${jobs.length}…`;
          try { await put(`/api/shop-items/${j.id}/image`, { data: await shrink(j.file) }); ok++; } catch (err) { failed.push(`${j.file.name}: ${err.message}`); }
        }
        if (failed.length) toast(`${ok} saved. ${failed.length} failed: ${failed.join("; ")}`, "warn"); else toast(`${ok} ${ok === 1 ? "photo" : "photos"} saved. They show in the shop now.`);
        d.close(); await reload();
      });
    };
  },
};
