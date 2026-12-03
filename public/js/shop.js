// The public shop: products with prices, a cart kept in this browser, and a short checkout. Orders are cash on delivery.
// Addresses: /shop (and / for a visitor) the products, /shop/cart, /shop/checkout, /shop/thanks.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const main = $("#main");
let shop = null;            // what /api/shop/catalog returned
let cart = load();          // product id -> pieces
let query = "";             // the search box on the product list

// ---------------------------------------------------------------- helpers
function load() {
  try {
    const o = JSON.parse(localStorage.getItem("wec.cart") || "{}");
    return Object.fromEntries(Object.entries(o).filter(([k, v]) => /^\d+$/.test(k) && Number.isInteger(v) && v > 0 && v <= 100));
  } catch { return {}; }
}
function save() { try { localStorage.setItem("wec.cart", JSON.stringify(cart)); } catch { /* private mode: the cart lives until the page closes */ } }
const money = (c) => "Rs " + (c % 100 === 0 ? (c / 100).toLocaleString("en-US") : (c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const product = (id) => shop.products.find((p) => String(p.id) === String(id));
const items = () => Object.entries(cart).map(([id, qty]) => ({ p: product(id), qty })).filter((x) => x.p);
const count = () => items().reduce((n, x) => n + x.qty, 0);
const total = () => items().reduce((n, x) => n + x.p.price * x.qty, 0);
const say = (msg) => { const l = $("#live"); l.textContent = ""; setTimeout(() => (l.textContent = msg), 30); };

async function api(method, path, body) {
  const res = await fetch(path, { method, headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "Something went wrong. Please try again."), { status: res.status });
  return data;
}

function thumb(p, big = true) {
  const inner = p.image ? `<img src="/api/shop/image/${p.id}?v=${encodeURIComponent(p.image)}" alt="" loading="lazy" decoding="async" width="400" height="300">`
    : `<span class="mono" aria-hidden="true">${esc([...p.name][0] || "?").toUpperCase()}</span>`;
  return `<div class="thumb">${inner}</div>`;
}

// ---------------------------------------------------------------- the shell: header count, cart bar, footer
function chrome() {
  const n = count();
  const badge = $("#cart-count");
  badge.textContent = n; badge.hidden = !n;
  $("#cart-btn").setAttribute("aria-label", n ? `Your cart, ${n} ${n === 1 ? "item" : "items"}` : "Your cart, empty");
  $("#brand-name").textContent = shop.company || "Shop";
  $("#foot-line").innerHTML = `${esc(shop.company || "")}${shop.phone ? ` · <a href="tel:${esc(shop.phone.replace(/\s/g, ""))}">${esc(shop.phone)}</a>` : ""}`;
  const bar = $("#cartbar"), view = route();
  if (n && view === "list") {
    bar.hidden = false;
    bar.innerHTML = `<div class="cartbar-in"><div><b>${money(total())}</b><small>${n} ${n === 1 ? "item" : "items"} in your cart</small></div><a class="btn gold" href="/shop/cart" data-nav>View cart</a></div>`;
  } else bar.hidden = true;
  document.body.classList.toggle("has-bar", !bar.hidden); // leaves room under the footer for the cart bar
}

// ---------------------------------------------------------------- the product list
function action(p) {
  if (!shop.open) return "";
  const q = cart[p.id] || 0;
  return q
    ? `<div class="step" role="group" aria-label="${esc(p.name)} quantity"><button type="button" data-act="dec" data-id="${p.id}" aria-label="One less ${esc(p.name)}">−</button><output aria-live="polite">${q}</output><button type="button" data-act="inc" data-id="${p.id}" aria-label="One more ${esc(p.name)}">+</button></div>`
    : `<button type="button" class="btn primary block" data-act="add" data-id="${p.id}" aria-label="Add ${esc(p.name)} to cart">Add to cart</button>`;
}
const card = (p) => `<li class="card" data-p="${p.id}">${thumb(p)}<div class="card-body"><h3>${esc(p.name)}</h3>${p.description ? `<p class="desc">${esc(p.description)}</p>` : ""}<div class="price">${money(p.price)}</div><div class="add">${action(p)}</div></div></li>`;

function viewList() {
  document.title = `${shop.company || "Shop"} · Order online`;
  const shown = shop.products.filter((p) => !query || (p.name + " " + p.description).toLowerCase().includes(query));
  main.innerHTML = `
    <section class="hero" aria-labelledby="h">
      <h1 id="h">${esc(shop.company || "Our shop")}</h1>
      <p>Choose what you need, see the price, and send your order. ${esc(shop.note || "")}</p>
      <div class="hero-row"><span class="pill">Pay in cash on delivery</span>${shop.phone ? `<a class="btn" href="tel:${esc(shop.phone.replace(/\s/g, ""))}">Call ${esc(shop.phone)}</a>` : ""}</div>
    </section>
    ${shop.open ? "" : `<div class="notice" role="status">We are not taking new orders right now. You can still look at the products and prices.</div>`}
    ${shop.products.length ? `
    <div class="tools"><h2>Products</h2><div class="search"><label class="sr-only" for="q">Search products</label><input class="input" id="q" type="search" placeholder="Search products" value="${esc(query)}" autocomplete="off"></div></div>
    <ul class="grid" id="grid">${shown.map(card).join("")}</ul>
    <p id="none" class="empty" ${shown.length ? "hidden" : ""}><b>Nothing matches “${esc(query)}”.</b><br>Try a shorter word.</p>`
    : `<div class="empty"><h2>Products are coming soon</h2><p>${shop.phone ? `To order now, please call ${esc(shop.phone)}.` : "Please check again later."}</p></div>`}`;
  const q = $("#q");
  if (q) q.addEventListener("input", () => {
    query = q.value.trim().toLowerCase();
    const hits = shop.products.filter((p) => !query || (p.name + " " + p.description).toLowerCase().includes(query));
    $("#grid").innerHTML = hits.map(card).join("");
    const none = $("#none"); none.hidden = !!hits.length; none.querySelector("b").textContent = `Nothing matches “${q.value.trim()}”.`;
  });
}

// ---------------------------------------------------------------- the cart
function viewCart() {
  document.title = `Your cart · ${shop.company || "Shop"}`;
  const list = items();
  if (!list.length) {
    main.innerHTML = `<div class="page"><a class="back" href="/shop" data-nav>← Back to the products</a><div class="empty"><h2>Your cart is empty</h2><p>Add a product to start your order.</p><a class="btn primary" href="/shop" data-nav>See the products</a></div></div>`;
    return;
  }
  main.innerHTML = `<div class="page"><a class="back" href="/shop" data-nav>← Add more products</a><h1>Your cart</h1>
    <ul class="lines">${list.map(({ p, qty }) => `<li class="line" data-p="${p.id}">${thumb(p)}<div class="line-main">
      <div class="line-top"><b>${esc(p.name)}</b><span class="line-sum">${money(p.price * qty)}</span></div>
      <div class="line-act"><div class="step" role="group" aria-label="${esc(p.name)} quantity"><button type="button" data-act="dec" data-id="${p.id}" aria-label="One less ${esc(p.name)}">−</button><output aria-live="polite">${qty}</output><button type="button" data-act="inc" data-id="${p.id}" aria-label="One more ${esc(p.name)}">+</button></div>
      <button type="button" class="link-btn" data-act="remove" data-id="${p.id}" aria-label="Remove ${esc(p.name)}">Remove</button></div>
      <span class="hint">${money(p.price)} each</span></div></li>`).join("")}</ul>
    <div class="sum"><div class="sum-row"><span>${count()} ${count() === 1 ? "item" : "items"}</span><span>${money(total())}</span></div>
      <div class="sum-row hint"><span>Payment</span><span>Cash on delivery</span></div>
      <div class="sum-row sum-total"><span>Total</span><span>${money(total())}</span></div></div>
    ${shop.open ? `<a class="btn primary block" href="/shop/checkout" data-nav>Continue to checkout</a>` : `<div class="notice">We are not taking new orders right now.</div>`}</div>`;
}

// ---------------------------------------------------------------- checkout
const PHONE = /^\+?\d{9,13}$/;
function viewCheckout() {
  document.title = `Checkout · ${shop.company || "Shop"}`;
  if (!count()) return go("/shop/cart", true);
  if (!shop.open) return go("/shop/cart", true);
  let draft = {}; try { draft = JSON.parse(sessionStorage.getItem("wec.draft") || "{}"); } catch { /* none */ }
  const v = (k) => esc(draft[k] || "");
  main.innerHTML = `<div class="page"><a class="back" href="/shop/cart" data-nav>← Back to the cart</a><h1>Your details</h1>
    <div id="alert" class="alert" role="alert" hidden></div>
    <form id="co" novalidate>
      <div class="panel">
        <div class="field"><label for="name">Your name</label><input class="input" id="name" name="name" autocomplete="name" value="${v("name")}" required></div>
        <div class="field"><label for="phone">Phone number</label><input class="input" id="phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="077 123 4567" value="${v("phone")}" required aria-describedby="phone-h"><span class="hint" id="phone-h">We phone this number to confirm your order.</span></div>
        <div class="field"><label for="address">Delivery address</label><textarea class="input" id="address" name="address" rows="3" autocomplete="street-address" required>${v("address")}</textarea></div>
        <div class="field"><label for="district">Town or district <span class="opt">(optional)</span></label><input class="input" id="district" name="district" autocomplete="address-level2" value="${v("district")}"></div>
        <div class="field"><label for="note">Note for us <span class="opt">(optional)</span></label><textarea class="input" id="note" name="note" rows="2" maxlength="300" placeholder="For example: call after 5 pm">${v("note")}</textarea></div>
        <div class="hp" aria-hidden="true"><label>Leave this empty <input name="website" tabindex="-1" autocomplete="off"></label></div>
      </div>
      <div class="sum"><div class="sum-row"><span>${count()} ${count() === 1 ? "item" : "items"}</span><span>${money(total())}</span></div>
        <div class="sum-row hint"><span>Payment</span><span>Cash on delivery</span></div>
        <div class="sum-row sum-total"><span>Total to pay</span><span>${money(total())}</span></div>
        ${shop.note ? `<p class="hint" style="margin:4px 0 0">${esc(shop.note)}</p>` : ""}</div>
      <button class="btn primary block" type="submit" id="send">Place my order</button>
    </form></div>`;
  const form = $("#co");
  const keep = () => { try { sessionStorage.setItem("wec.draft", JSON.stringify(Object.fromEntries(["name", "phone", "address", "district", "note"].map((k) => [k, form[k].value])))); } catch { /* ignore */ } };
  form.addEventListener("input", keep);
  const fail = (el, msg) => { el.setAttribute("aria-invalid", "true"); let e = el.parentElement.querySelector(".err"); if (!e) { e = document.createElement("span"); e.className = "err"; e.id = el.id + "-e"; el.parentElement.append(e); } e.textContent = msg; el.setAttribute("aria-describedby", e.id); };
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    form.querySelectorAll("[aria-invalid]").forEach((x) => { x.removeAttribute("aria-invalid"); x.removeAttribute("aria-describedby"); });
    form.querySelectorAll(".err").forEach((x) => x.remove());
    $("#alert").hidden = true;
    const f = Object.fromEntries(new FormData(form)); // the phone box is also read below without spaces
    const phone = f.phone.replace(/[\s\-().]/g, "");
    const bad = [];
    if (f.name.trim().length < 2) bad.push([form.name, "Please enter your name"]);
    if (!PHONE.test(phone)) bad.push([form.phone, "Please enter a phone number we can call, for example 077 123 4567"]);
    if (f.address.trim().length < 8) bad.push([form.address, "Please enter your full delivery address"]);
    if (bad.length) { bad.forEach(([el, m]) => fail(el, m)); bad[0][0].focus(); return; }
    const btn = $("#send"); btn.disabled = true; btn.textContent = "Sending your order…";
    try {
      const done = await api("POST", "/api/shop/orders", { name: f.name, phone, address: f.address, district: f.district, note: f.note, website: f.website,
        items: items().map((x) => ({ product_id: x.p.id, qty: x.qty })) });
      cart = {}; save(); try { sessionStorage.removeItem("wec.draft"); sessionStorage.setItem("wec.last", JSON.stringify(done)); } catch { /* ignore */ }
      go("/shop/thanks");
    } catch (e) {
      btn.disabled = false; btn.textContent = "Place my order";
      const a = $("#alert"); a.textContent = e.message; a.hidden = false; a.scrollIntoView({ block: "center" });
      if (e.status === 409) { await refresh(); say("Your cart was updated"); }
    }
  });
}

// ---------------------------------------------------------------- thanks
function viewThanks() {
  document.title = `Order received · ${shop.company || "Shop"}`;
  let last = null; try { last = JSON.parse(sessionStorage.getItem("wec.last") || "null"); } catch { /* none */ }
  if (!last) return go("/shop", true);
  main.innerHTML = `<div class="page"><div class="done">
    <div class="tick" aria-hidden="true"><svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></div>
    <h1>Thank you, we have your order</h1>
    <div>Your order number</div><div class="order-no">${esc(last.order_no)}</div>
    ${last.total ? `<div>Total to pay on delivery: <b>${money(last.total)}</b></div>` : ""}
    <ol class="next"><li>We phone you to confirm your order.</li><li>We bring it to your address.</li><li>You pay in cash when it arrives.</li></ol>
    ${shop.phone ? `<p>Questions? Call <a href="tel:${esc(shop.phone.replace(/\s/g, ""))}">${esc(shop.phone)}</a> and tell us your order number.</p>` : ""}
    <a class="btn primary" href="/shop" data-nav>Back to the shop</a></div></div>`;
}

// ---------------------------------------------------------------- routing
function route() {
  const p = location.pathname.replace(/\/+$/, "");
  return p === "/shop/cart" ? "cart" : p === "/shop/checkout" ? "checkout" : p === "/shop/thanks" ? "thanks" : "list";
}
const VIEWS = { list: viewList, cart: viewCart, checkout: viewCheckout, thanks: viewThanks };
function draw({ focus = false } = {}) {
  VIEWS[route()]();
  chrome();
  if (!focus) return;
  window.scrollTo(0, 0);
  const h = main.querySelector("h1, h2"); // move focus to the new page's heading so a screen reader announces it
  if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }
}
function go(path, replace = false) {
  history[replace ? "replaceState" : "pushState"]({}, "", path);
  draw({ focus: true });
}
window.addEventListener("popstate", () => draw({ focus: true }));

// ---------------------------------------------------------------- clicks: add, more, less, remove, and in-page links
document.addEventListener("click", (e) => {
  const link = e.target.closest("a[data-nav]");
  if (link && !(e.ctrlKey || e.metaKey || e.shiftKey || e.button)) { e.preventDefault(); go(link.getAttribute("href")); return; }
  const b = e.target.closest("button[data-act]");
  if (!b) return;
  const id = b.dataset.id, p = product(id);
  if (!p) return;
  const was = cart[id] || 0;
  if (b.dataset.act === "add") cart[id] = 1;
  else if (b.dataset.act === "inc") cart[id] = Math.min(100, was + 1);
  else if (b.dataset.act === "dec") { if (was > 1) cart[id] = was - 1; else delete cart[id]; }
  else if (b.dataset.act === "remove") delete cart[id];
  save();
  say(cart[id] ? `${p.name}: ${cart[id]} in your cart` : `${p.name} removed from your cart`);
  if (route() === "list") { // only this card changes, so the page does not jump
    const slot = main.querySelector(`[data-p="${id}"] .add`);
    if (slot) { slot.innerHTML = action(p); (slot.querySelector(`[data-act="inc"]`) || slot.querySelector("button"))?.focus(); }
    chrome();
  } else {
    const y = window.scrollY; draw(); window.scrollTo(0, y);
    (main.querySelector(`[data-p="${id}"] [data-act="inc"]`))?.focus();
  }
});

// ---------------------------------------------------------------- start
async function refresh() {
  shop = await api("GET", "/api/shop/catalog");
  // anything in the cart that is no longer on sale is dropped
  const gone = Object.keys(cart).filter((id) => !product(id));
  if (gone.length) { gone.forEach((id) => delete cart[id]); save(); }
  draw();
}
// The home address shows the shop to everyone; someone already signed in to the staff system is sent on to it. (The sign-in cookie cannot be read here,
// so the server is asked. A visitor gets "no user" and stays; any failure also just leaves them in the shop.)
if (location.pathname === "/") api("GET", "/api/auth/state").then((s) => { if (s.user) location.replace("/home"); }).catch(() => {});
refresh().catch((e) => {
  main.innerHTML = `<div class="page"><div class="empty"><h2>The shop could not load</h2><p>Please check your internet connection and try again.</p><button class="btn primary" id="retry" type="button">Try again</button><p class="hint">${esc(e.message)}</p></div></div>`;
  $("#retry").onclick = () => location.reload();
});
