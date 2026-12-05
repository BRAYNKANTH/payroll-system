// The public shop, laid out like the shops people already know: search in the header, an account, a cart with an order summary, a numbered
// checkout and "Your Orders". Orders are cash on delivery; a customer can order with an account or as a guest.
// Addresses: /shop products, /shop/cart, /shop/checkout, /shop/thanks, /shop/account (sign in; ?new=1 create), /shop/orders, /shop/profile.
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const BRAND = "wec.lk";     // the shop goes by its web address, not the full company name

const main = $("#main");
let shop = null;           // what /api/shop/catalog returned
let me = null;              // the signed-in customer, or null
let cart = load();          // product id -> pieces
let query = "";             // the header search
let sort = "name";          // the product list order
let cat = "All";            // the category pill that is on
const chosen = {};          // item id -> the size or colour picked in its drop-down (variant id)
let orderFilter = "all";    // Your Orders filter

// ---------------------------------------------------------------- helpers
function load() {
  try {
    const o = JSON.parse(localStorage.getItem("wec.cart2") || "{}");
    return Object.fromEntries(Object.entries(o).filter(([k, v]) => /^\d+$/.test(k) && Number.isInteger(v) && v > 0 && v <= 100));
  } catch { return {}; }
}
function save() { try { localStorage.setItem("wec.cart2", JSON.stringify(cart)); } catch { /* private mode: the cart lives until the page closes */ } }
const money = (c) => "Rs " + (c % 100 === 0 ? (c / 100).toLocaleString("en-US") : (c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const product = (id) => shop.products.find((p) => String(p.id) === String(id));   // one buyable size/colour (a "variant")
// The catalogue lists one entry per size or colour; the shop shows one card per item, with a drop-down when there is a choice.
function groups() {
  const m = new Map();
  for (const p of shop.products) {
    if (!m.has(p.item)) m.set(p.item, { item: p.item, name: p.name, description: p.description, category: p.category, optionName: p.option_name, image: p.image, variants: [] });
    m.get(p.item).variants.push(p);
  }
  return [...m.values()];
}
const group = (item) => groups().find((g) => String(g.item) === String(item));
const pick = (g) => g.variants.find((v) => String(v.id) === String(chosen[g.item])) || g.variants[0];   // the size or colour now chosen for an item
const items = () => Object.entries(cart).map(([id, qty]) => ({ p: product(id), qty })).filter((x) => x.p);
const count = () => items().reduce((n, x) => n + x.qty, 0);
const total = () => items().reduce((n, x) => n + x.p.price * x.qty, 0);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const say = (msg) => { const l = $("#live"); l.textContent = ""; setTimeout(() => (l.textContent = msg), 30); };
const telHref = (p) => `tel:${esc(String(p).replace(/\s/g, ""))}`;
const longDate = (iso) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

async function api(method, path, body) {
  const res = await fetch(path, { method, headers: { "Content-Type": "application/json", "X-Requested-With": "fetch" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || "Something went wrong. Please try again."), { status: res.status });
  return data;
}

// ---------------------------------------------------------------- sample pictures
// A product with no photo yet gets a drawn sample picture chosen by what it is (a torch, a bulb, a bottle, a gadget or a pack). It is plain art,
// not a photo of the real product, and says so. Uploading a real photo in the staff system replaces it at once.
const TINTS = [["#e4edfa", "#a9c4ee", "#1d4a87"], ["#f7eed4", "#e6c777", "#86600c"], ["#e1f2ed", "#93cfbf", "#1c6b5b"], ["#ece7f6", "#bdaee0", "#4d3a8a"]];
const hash = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
function kindOf(name) {
  const n = name.toLowerCase();
  if (/torch|eyes? light/.test(n)) return "torch";
  if (/bulb|lamp|(^|\s)\d+\s?w\b/.test(n)) return "bulb";
  if (/liquid|clorex|clorox|vim|shine|spray|soap|blue|cleaner|polish|dust/.test(n)) return "bottle";
  if (/fan|trimmer|massag|bat\b|blu?e?tooth|cable|selfi|stick|esb|charg|mop|roller/.test(n)) return "device";
  return "box";
}
function art(p) {
  const [bg, mid, deep] = TINTS[hash(p.name) % TINTS.length], id = `g${p.item ?? p.id}`, letter = esc(([...p.name][0] || "?").toUpperCase());
  const shape = {
    torch: `<g transform="rotate(-26 200 150)"><polygon points="300,150 420,80 420,220" fill="#fff3b8" opacity=".55"/><rect x="96" y="128" width="170" height="44" rx="12" fill="${deep}"/><rect x="132" y="128" width="9" height="44" fill="#fff" opacity=".22"/><rect x="262" y="114" width="46" height="72" rx="9" fill="${mid}"/><ellipse cx="308" cy="150" rx="8" ry="30" fill="#fff8d6"/><rect x="170" y="140" width="46" height="20" rx="6" fill="#fff" opacity=".85"/></g>`,
    bulb: `<g><g stroke="${mid}" stroke-width="5" stroke-linecap="round"><path d="M200 38v18M126 66l13 13M274 66l-13 13M104 130h18M278 130h18"/></g><circle cx="200" cy="130" r="58" fill="#fff6c7" stroke="${deep}" stroke-width="4"/><path d="M178 190h44v28a22 22 0 0 1-44 0Z" fill="${deep}"/><path d="M180 200h40M180 212h40" stroke="#fff" stroke-width="3" opacity=".5"/><path d="M180 150l10-18 10 18 10-18 10 18" fill="none" stroke="${deep}" stroke-width="4" stroke-linejoin="round"/></g>`,
    bottle: `<g><rect x="182" y="58" width="36" height="26" rx="6" fill="${deep}"/><rect x="186" y="82" width="28" height="26" fill="${mid}"/><rect x="152" y="104" width="96" height="136" rx="22" fill="${mid}"/><rect x="152" y="104" width="30" height="136" rx="15" fill="#fff" opacity=".2"/><rect x="164" y="146" width="72" height="66" rx="8" fill="#fffdf8"/><rect x="164" y="146" width="72" height="9" fill="${deep}"/><text x="200" y="200" text-anchor="middle" font-family="Newsreader, Georgia, serif" font-weight="600" font-size="36" fill="${deep}">${letter}</text></g>`,
    device: `<g><path d="M118 238c-40 0-40-52 0-52h40" fill="none" stroke="${deep}" stroke-width="6" stroke-linecap="round"/><rect x="150" y="84" width="104" height="150" rx="26" fill="${deep}"/><rect x="164" y="98" width="76" height="62" rx="12" fill="${mid}"/><circle cx="202" cy="196" r="14" fill="#fff" opacity=".9"/><circle cx="202" cy="196" r="6" fill="${deep}"/><rect x="170" y="116" width="64" height="8" rx="4" fill="#fff" opacity=".55"/><rect x="170" y="132" width="40" height="8" rx="4" fill="#fff" opacity=".4"/></g>`,
    box: `<g><path d="M120 120l80-34 80 34v104l-80 30-80-30Z" fill="${mid}"/><path d="M120 120l80 30 80-30" fill="none" stroke="${deep}" stroke-width="4" stroke-linejoin="round"/><path d="M200 150v104" stroke="${deep}" stroke-width="4"/><path d="M120 120v104l80 30V150Z" fill="#fff" opacity=".18"/><rect x="160" y="170" width="34" height="26" rx="4" fill="#fffdf8" opacity=".9"/><text x="177" y="190" text-anchor="middle" font-family="Newsreader, Georgia, serif" font-weight="600" font-size="20" fill="${deep}">${letter}</text></g>`,
  }[kindOf(p.name)];
  return `<svg class="art" viewBox="0 0 400 300" preserveAspectRatio="xMidYMid slice" role="img" aria-label="Sample picture, not a photo of ${esc(p.name)}"><defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${bg}"/><stop offset="1" stop-color="#fffdf8"/></linearGradient></defs><rect width="400" height="300" fill="url(#${id})"/><ellipse cx="200" cy="256" rx="96" ry="12" fill="${deep}" opacity=".12"/>${shape}</svg>`;
}
// A product's picture: the real photo when there is one, else the sample.
const pic = (p, { soon = true } = {}) => `<div class="thumb">${p.image
  ? `<img src="/api/shop/image/${p.item}?v=${encodeURIComponent(p.image)}" alt="${esc(p.name)}" loading="lazy" decoding="async" width="400" height="300">`
  : `${art(p)}${soon ? `<span class="soon">Photo coming soon</span>` : ""}`}<span class="sheen" aria-hidden="true"></span></div>`;
// The same, for a product that is in an old order and may no longer be on sale.
const picById = (id, name) => { const p = id && product(id); return p ? pic(p, { soon: false }) : `<div class="thumb">${art({ id: `o${id || 0}`, name })}</div>`; };

// ---------------------------------------------------------------- header, cart bar and footer
const ICON = {
  search: `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>`,
  cash: `<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="6" width="19" height="12" rx="2"/><circle cx="12" cy="12" r="2.8"/><path d="M6 9.5v.01M18 14.5v.01"/></svg>`,
  cashSm: `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="vertical-align:-3px"><rect x="2.5" y="6" width="19" height="12" rx="2"/><circle cx="12" cy="12" r="2.8"/></svg>`,
  phone: `<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2Z"/></svg>`,
  truck: `<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 6h11v10H2zM13 9h4l4 4v3h-8"/><circle cx="7" cy="17.5" r="1.8"/><circle cx="17" cy="17.5" r="1.8"/></svg>`,
};
function chrome() {
  const n = count();
  const badge = $("#cart-count");
  const grew = n > Number(badge.textContent || 0);
  badge.textContent = n;
  badge.classList.toggle("zero", !n);
  if (grew) { badge.classList.remove("pop"); void badge.offsetWidth; badge.classList.add("pop"); } // a little bounce when something is added
  $("#cart-btn").setAttribute("aria-label", n ? `Your cart, ${plural(n, "item", "items")}` : "Your cart, empty");
  $("#brand-name").textContent = BRAND;
  const a = $("#acct-link");
  a.innerHTML = me ? `<small>Hello, ${esc(me.name.split(" ")[0])}</small><b>Account</b>` : `<small>Hello, sign in</small><b>Account</b>`;
  a.setAttribute("href", me ? "/shop/profile" : "/shop/account");
  $("#foot-name").textContent = BRAND;
  $("#foot-line").innerHTML = shop.phone ? `Questions? Call <a href="${telHref(shop.phone)}">${esc(shop.phone)}</a>` : "";
  // the bottom tab bar (phones): the open tab, the cart count and where Account leads
  const view0 = route(), tabOf = { list: "list", orders: "orders", account: "account", profile: "account", cart: "cart", checkout: "cart", thanks: "list" }[view0];
  document.querySelectorAll("#tabbar [data-tab]").forEach((t) => { const on = t.dataset.tab === tabOf; t.classList.toggle("on", on); on ? t.setAttribute("aria-current", "page") : t.removeAttribute("aria-current"); });
  $("#tab-acct").setAttribute("href", me ? "/shop/profile" : "/shop/account");
  const tc = $("#tab-count"); tc.textContent = n; tc.hidden = !n;
  const bar = $("#cartbar"), view = route();
  if (n && view === "list") {
    bar.hidden = false;
    bar.innerHTML = `<div class="cartbar-in"><div><b>${money(total())}</b><small>${plural(n, "item", "items")} in your cart</small></div><a class="btn gold" href="/shop/cart" data-nav>View cart</a></div>`;
  } else bar.hidden = true;
  document.body.classList.toggle("has-bar", !bar.hidden); // leaves room under the footer for the cart bar
}

// ---------------------------------------------------------------- the product list
function action(p) {
  if (!shop.open) return "";
  const q = cart[p.id] || 0;
  return q
    ? `<div class="step" role="group" aria-label="${esc(p.title)} quantity"><button type="button" data-act="dec" data-id="${p.id}" aria-label="One less ${esc(p.title)}">−</button><output aria-live="polite">${q}</output><button type="button" data-act="inc" data-id="${p.id}" aria-label="One more ${esc(p.title)}">+</button></div>`
    : `<button type="button" class="btn primary block" data-act="add" data-id="${p.id}" aria-label="Add ${esc(p.title)} to cart">Add to cart</button>`;
}
// The drop-down for an item that comes in sizes or colours; nothing at all for an item with one price.
const choose = (g, where) => {
  if (g.variants.length < 2) return "";
  const sel = pick(g), priced = new Set(g.variants.map((v) => v.price)).size > 1;   // show each price on its button only when the prices differ
  return `<fieldset class="opts"><legend>Choose ${esc((g.optionName || "size / colour").toLowerCase())}</legend><div class="chips">${g.variants.map((v) =>
    `<label class="chip"><input type="radio" class="pick" name="opt-${where}-${g.item}" value="${v.id}" data-item="${g.item}" ${v.id === sel.id ? "checked" : ""}><span class="chip-l">${esc(v.label)}</span>${priced ? `<small>${money(v.price)}</small>` : ""}</label>`).join("")}</div></fieldset>`;
};
const card = (g, i = 0) => { const p = pick(g); return `<li class="card" data-item="${g.item}" style="--i:${Math.min(i, 11)}">${pic(g)}<div class="card-body"><h3><button type="button" class="pv-link" data-act="view" data-item="${g.item}">${esc(g.name)}</button></h3>${g.description ? `<p class="desc">${esc(g.description)}</p>` : ""}${choose(g, "card")}<div class="price">${money(p.price)}</div><div class="add">${action(p)}</div></div></li>`; };
const SORTS = { name: "Name, A to Z", low: "Price, low to high", high: "Price, high to low" };
function visible() {
  const q = query.toLowerCase();
  const rows = groups().filter((g) => (cat === "All" || g.category === cat) && (!q || (g.name + " " + g.description + " " + g.category + " " + g.variants.map((v) => v.label).join(" ")).toLowerCase().includes(q)));
  const low = (g) => Math.min(...g.variants.map((v) => v.price));
  return rows.sort(sort === "low" ? (a, b) => low(a) - low(b) : sort === "high" ? (a, b) => low(b) - low(a) : (a, b) => a.name.localeCompare(b.name));
}
// the category pills: only when the shop has more than one category
function pills() {
  const all = groups(), names = [...new Set(all.map((g) => g.category))].sort((a, b) => a.localeCompare(b));
  if (names.length < 2) return "";
  return `<div class="pills cats" id="cats" role="group" aria-label="Categories">${["All", ...names].map((c) => `<button type="button" data-cat="${esc(c)}" class="${c === cat ? "on" : ""}">${esc(c)} <small>${c === "All" ? all.length : all.filter((g) => g.category === c).length}</small></button>`).join("")}</div>`;
}

function viewList() {
  document.title = `${BRAND} · Order online`;
  const shown = visible(), searching = !!query;
  main.innerHTML = `
    ${searching ? "" : `<section class="hero" aria-labelledby="h">
      <div class="eyebrow">Order online</div>
      <h1 id="h">${esc(BRAND)}</h1>
      <p>Choose what you need, see the price and send your order. ${esc(shop.note || "")}</p>
      <div class="hero-row"><a class="btn gold" href="#products">Shop the products</a>${shop.phone ? `<a class="btn light" href="${telHref(shop.phone)}">Call ${esc(shop.phone)}</a>` : ""}</div>
    </section>
    <div class="trust"><div>${ICON.cash}<p><b>Cash on delivery</b><span>Pay when your order arrives</span></p></div><div>${ICON.phone}<p><b>We confirm by phone</b><span>Every order, before it is sent</span></p></div><div>${ICON.truck}<p><b>Delivered to you</b><span>To your address</span></p></div></div>`}
    ${shop.open ? "" : `<div class="notice" role="status">We are not taking new orders right now. You can still look at the products and prices.</div>`}
    ${shop.products.length ? `
    <div class="tools" id="products"><div><h2>${searching ? `Results for “${esc(query)}”` : "Products"}</h2><div class="sub" id="count">${plural(shown.length, "product", "products")}${searching ? ` · <a href="/shop" data-nav data-clear>Clear search</a>` : ""}</div></div>
      <label class="sortbox">Sort by <select class="input" id="sort">${Object.entries(SORTS).map(([k, l]) => `<option value="${k}" ${k === sort ? "selected" : ""}>${l}</option>`).join("")}</select></label></div>
    ${pills()}
    <ul class="grid" id="grid">${shown.map(card).join("")}</ul>
    <p id="none" class="empty" ${shown.length ? "hidden" : ""}><b>${esc(noneText())}</b><br>Try a shorter word or another category.</p>`
    : `<div class="empty"><h2>Products are coming soon</h2><p>${shop.phone ? `To order now, please call ${esc(shop.phone)}.` : "Please check again later."}</p></div>`}`;
  $("#sort")?.addEventListener("change", (e) => { sort = e.target.value; redrawGrid(); });
}
const noneText = () => (query ? `Nothing matches “${query}”.` : "Nothing in this category yet.");
function redrawGrid() {
  const grid = $("#grid"); if (!grid) return;
  const shown = visible();
  grid.innerHTML = shown.map(card).join("");
  const none = $("#none"); none.hidden = !!shown.length; none.querySelector("b").textContent = noneText();
  document.querySelectorAll("#cats button").forEach((b) => b.classList.toggle("on", b.dataset.cat === cat));
  const c = $("#count"); if (c) c.firstChild.textContent = plural(shown.length, "product", "products");
}

// ---------------------------------------------------------------- the cart
const stepper = (p, qty) => `<div class="step" role="group" aria-label="${esc(p.title)} quantity"><button type="button" data-act="dec" data-id="${p.id}" aria-label="One less ${esc(p.title)}">−</button><output aria-live="polite">${qty}</output><button type="button" data-act="inc" data-id="${p.id}" aria-label="One more ${esc(p.title)}">+</button></div>`;
const summaryRows = () => `<div class="sum-row"><span>Items (${count()})</span><span>${money(total())}</span></div><div class="sum-row"><span>Payment</span><span>Cash on delivery</span></div>`;

function viewCart() {
  document.title = `Your cart · ${BRAND}`;
  const list = items();
  if (!list.length) {
    main.innerHTML = `<div class="page"><div class="empty"><h2>Your cart is empty</h2><p>Add a product to start your order.</p><a class="btn primary" href="/shop" data-nav>Continue shopping</a>${me ? "" : `<p class="hint" style="margin-top:14px"><a href="/shop/account" data-nav>Sign in</a> to see your saved details and orders.</p>`}</div></div>`;
    return;
  }
  main.innerHTML = `<div class="wide"><h1 class="plain">Shopping Cart</h1>
    <div class="two-col">
      <section class="box cart-main" aria-label="Items in your cart">
        <div class="cart-head"><span>Items</span><span>Price</span></div>
        <ul class="clines">${list.map(({ p, qty }) => `<li class="cline" data-p="${p.id}">${pic(p, { soon: false })}<div class="cline-main">
          <b class="cline-name">${esc(p.title)}</b><span class="green">Cash on delivery available</span>
          <div class="cline-act">${stepper(p, qty)}<button type="button" class="link-btn" data-act="remove" data-id="${p.id}" aria-label="Delete ${esc(p.title)}">Delete</button></div></div>
          <div class="cline-price"><b>${money(p.price * qty)}</b>${qty > 1 ? `<span class="hint">${money(p.price)} each</span>` : ""}</div></li>`).join("")}</ul>
        <div class="subtotal-line">Subtotal (${plural(count(), "item", "items")}): <b>${money(total())}</b></div>
      </section>
      <aside class="box side" aria-label="Order summary">
        <div class="subtotal-big">Subtotal (${plural(count(), "item", "items")}): <b>${money(total())}</b></div>
        <p class="green small">${ICON.cash.replace('width="30" height="30"', 'width="18" height="18"')} Pay in cash when your order arrives.</p>
        ${shop.open ? `<a class="btn gold block" href="/shop/checkout" data-nav>Proceed to checkout</a>` : `<div class="notice">We are not taking new orders right now.</div>`}
        <a class="btn block" href="/shop" data-nav>Continue shopping</a>
      </aside>
    </div></div>`;
}

// ---------------------------------------------------------------- checkout
function viewCheckout() {
  document.title = `Checkout · ${BRAND}`;
  if (!count() || !shop.open) return go("/shop/cart", true);
  let draft = {}; try { draft = JSON.parse(sessionStorage.getItem("wec.draft") || "{}"); } catch { /* none */ }
  const v = (k, fallback = "") => esc(draft[k] ?? fallback);
  main.innerHTML = `<div class="wide"><h1 class="plain">Checkout <span class="hint">(${plural(count(), "item", "items")})</span></h1>
    <div id="alert" class="alert" role="alert" hidden></div>
    <form id="co" novalidate><div class="two-col">
      <div class="steps">
        <section class="box"><h2 class="step-h"><span class="n">1</span> Delivery address</h2>
          ${me ? `<p class="hint">Signed in as <b>${esc(me.name)}</b>. We use your saved details; you can change them for this order.</p>` : `<p class="hint">Already have an account? <a href="/shop/account" data-nav data-next="checkout">Sign in</a> for faster checkout, or just fill in the form.</p>`}
          <div class="two"><div class="field"><label for="name">Full name</label><input class="input" id="name" name="name" autocomplete="name" value="${v("name", me?.name)}" required></div>
          <div class="field"><label for="phone">Mobile number</label><input class="input" id="phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="077 123 4567" value="${v("phone", me?.phone)}" required aria-describedby="phone-h"><span class="hint" id="phone-h">We phone this number to confirm your order.</span></div></div>
          <div class="field"><label for="address">Delivery address</label><textarea class="input" id="address" name="address" rows="3" autocomplete="street-address" required>${v("address", me?.address)}</textarea></div>
          <div class="two"><div class="field"><label for="district">Town or district <span class="opt">(optional)</span></label><input class="input" id="district" name="district" autocomplete="address-level2" value="${v("district", me?.district)}"></div>
          <div class="field"><label for="note">Note for us <span class="opt">(optional)</span></label><input class="input" id="note" name="note" maxlength="300" placeholder="For example: call after 5 pm" value="${v("note")}"></div></div>
          <div class="hp" aria-hidden="true"><label>Leave this empty <input name="website" tabindex="-1" autocomplete="off"></label></div>
        </section>
        <section class="box"><h2 class="step-h"><span class="n">2</span> Payment method</h2>
          <label class="choice"><input type="radio" name="pay" checked> <span><b>Cash on delivery</b><small>Pay in cash when your order arrives.</small></span></label></section>
        <section class="box"><h2 class="step-h"><span class="n">3</span> Review items</h2>
          <ul class="rlines">${items().map(({ p, qty }) => `<li>${pic(p, { soon: false })}<div><b>${esc(p.title)}</b><span class="hint">${qty} × ${money(p.price)}</span></div><b>${money(p.price * qty)}</b></li>`).join("")}</ul>
          <a class="touch" href="/shop/cart" data-nav>Change items</a></section>
      </div>
      <aside class="box side" aria-label="Order summary"><button class="btn gold block" type="submit" id="send">Place your order</button>
        <p class="hint small center">By placing your order you agree that we phone you to confirm it.</p>
        <h2 class="side-h">Order Summary</h2>${summaryRows()}<div class="sum-row sum-total"><span>Order total</span><span>${money(total())}</span></div>
        ${shop.note ? `<p class="hint small">${esc(shop.note)}</p>` : ""}</aside>
    </div></form></div>`;
  const form = $("#co");
  const keep = () => { try { sessionStorage.setItem("wec.draft", JSON.stringify(Object.fromEntries(["name", "phone", "address", "district", "note"].map((k) => [k, form[k].value])))); } catch { /* ignore */ } };
  form.addEventListener("input", keep);
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    clearErrors(form); $("#alert").hidden = true;
    const f = Object.fromEntries(new FormData(form));
    const phone = f.phone.replace(/[\s\-().]/g, "");
    const bad = [];
    if (f.name.trim().length < 2) bad.push([form.name, "Please enter your name"]);
    if (!/^\+?\d{9,13}$/.test(phone)) bad.push([form.phone, "Please enter a phone number we can call, for example 077 123 4567"]);
    if (f.address.trim().length < 8) bad.push([form.address, "Please enter your full delivery address"]);
    if (bad.length) { bad.forEach(([el, m]) => fail(el, m)); bad[0][0].focus(); return; }
    const btn = $("#send"); btn.disabled = true; btn.textContent = "Placing your order…";
    try {
      const done = await api("POST", "/api/shop/orders", { name: f.name, phone, address: f.address, district: f.district, note: f.note, website: f.website,
        items: items().map((x) => ({ product_id: x.p.id, qty: x.qty })) });
      cart = {}; save(); try { sessionStorage.removeItem("wec.draft"); sessionStorage.setItem("wec.last", JSON.stringify(done)); } catch { /* ignore */ }
      go("/shop/thanks");
    } catch (e) {
      btn.disabled = false; btn.textContent = "Place your order";
      const a = $("#alert"); a.textContent = e.message; a.hidden = false; a.scrollIntoView({ block: "center" });
      if (e.status === 409) { await refresh(); say("Your cart was updated"); }
    }
  });
}
function fail(el, msg) {
  el.setAttribute("aria-invalid", "true");
  let e = el.parentElement.querySelector(".err");
  if (!e) { e = document.createElement("span"); e.className = "err"; e.id = (el.id || el.name) + "-e"; el.parentElement.append(e); }
  e.textContent = msg; el.setAttribute("aria-describedby", e.id);
}
function clearErrors(form) {
  form.querySelectorAll("[aria-invalid]").forEach((x) => { x.removeAttribute("aria-invalid"); x.removeAttribute("aria-describedby"); });
  form.querySelectorAll(".err").forEach((x) => x.remove());
}

// ---------------------------------------------------------------- thanks
function viewThanks() {
  document.title = `Order received · ${BRAND}`;
  let last = null; try { last = JSON.parse(sessionStorage.getItem("wec.last") || "null"); } catch { /* none */ }
  if (!last) return go("/shop", true);
  main.innerHTML = `<div class="page"><div class="done">
    <div class="tick" aria-hidden="true"><svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></div>
    <h1>Thank you, we have your order</h1>
    <div>Your order number</div><div class="order-no">${esc(last.order_no)}</div>
    ${last.total ? `<div>Total to pay on delivery: <b>${money(last.total)}</b></div>` : ""}
    <ol class="next"><li>We phone you to confirm your order.</li><li>We bring it to your address.</li><li>You pay in cash when it arrives.</li></ol>
    ${me ? `<p><a class="btn primary" href="/shop/orders" data-nav>View your orders</a></p>`
        : `<p class="hint">Want to see your orders any time? <a href="/shop/account?new=1" data-nav>Create an account</a> with the same mobile number.</p>`}
    ${shop.phone ? `<p class="hint">Questions? Call <a href="${telHref(shop.phone)}">${esc(shop.phone)}</a> and tell us your order number.</p>` : ""}
    <a class="btn" href="/shop" data-nav>Continue shopping</a></div></div>`;
}

// ---------------------------------------------------------------- account: sign in and create
function afterSignIn() {
  let next = null; try { next = sessionStorage.getItem("wec.next"); sessionStorage.removeItem("wec.next"); } catch { /* none */ }
  go(next === "checkout" ? "/shop/checkout" : next === "orders" ? "/shop/orders" : count() ? "/shop/cart" : "/shop");
}
function viewAccount() {
  if (me) return go("/shop/profile", true);
  const creating = new URLSearchParams(location.search).has("new");
  document.title = `${creating ? "Create account" : "Sign in"} · ${BRAND}`;
  main.innerHTML = `<div class="auth"><a class="auth-brand" href="/shop" data-nav>${esc(BRAND)}</a>
    <div class="box authbox"><h1>${creating ? "Create account" : "Sign in"}</h1>
      <div id="alert" class="alert" role="alert" hidden></div>
      <form id="af" novalidate>
        ${creating ? `<div class="field"><label for="name">Your name</label><input class="input" id="name" name="name" autocomplete="name" required></div>` : ""}
        <div class="field"><label for="phone">Mobile number</label><input class="input" id="phone" name="phone" type="tel" inputmode="tel" autocomplete="${creating ? "tel" : "username"}" placeholder="077 123 4567" required></div>
        <div class="field"><label for="password">Password</label><input class="input" id="password" name="password" type="password" autocomplete="${creating ? "new-password" : "current-password"}" required ${creating ? 'aria-describedby="pw-h"' : ""}>${creating ? `<span class="hint" id="pw-h">At least 8 characters, with letters and numbers.</span>` : ""}</div>
        ${creating ? `<div class="field"><label for="password2">Re-enter password</label><input class="input" id="password2" name="password2" type="password" autocomplete="new-password" required></div>
          <div class="hp" aria-hidden="true"><label>Leave this empty <input name="website" tabindex="-1" autocomplete="off"></label></div>` : ""}
        <button class="btn gold block" type="submit" id="go">${creating ? "Create your account" : "Sign in"}</button>
        <p class="hint small">${creating ? "We use your mobile number to find your orders. We never share it." : "Forgot your password? Please phone us and we will help."}</p>
      </form></div>
    <div class="divider"><span>${creating ? "Already have an account?" : `New to ${esc(BRAND)}?`}</span></div>
    <a class="btn block" href="${creating ? "/shop/account" : "/shop/account?new=1"}" data-nav>${creating ? "Sign in" : "Create your account"}</a></div>`;
  const form = $("#af");
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    clearErrors(form); $("#alert").hidden = true;
    const f = Object.fromEntries(new FormData(form));
    const bad = [];
    if (creating && f.name.trim().length < 2) bad.push([form.name, "Please enter your name"]);
    if (!/^\+?\d{9,13}$/.test(f.phone.replace(/[\s\-().]/g, ""))) bad.push([form.phone, "Please enter your mobile number, for example 077 123 4567"]);
    if (!f.password) bad.push([form.password, "Please enter your password"]);
    else if (creating && (f.password.length < 8 || !/[A-Za-z]/.test(f.password) || !/\d/.test(f.password))) bad.push([form.password, "Use at least 8 characters, with letters and numbers"]);
    if (creating && f.password && f.password !== f.password2) bad.push([form.password2, "The two passwords are not the same"]);
    if (bad.length) { bad.forEach(([el, m]) => fail(el, m)); bad[0][0].focus(); return; }
    const btn = $("#go"), label = btn.textContent; btn.disabled = true; btn.textContent = creating ? "Creating your account…" : "Signing in…";
    try {
      me = (await api("POST", creating ? "/api/shop/register" : "/api/shop/login", f)).customer;
      say(`Signed in as ${me.name}`);
      afterSignIn();
    } catch (e) {
      btn.disabled = false; btn.textContent = label;
      const a = $("#alert"); a.textContent = e.message; a.hidden = false;
    }
  });
}

// ---------------------------------------------------------------- Your Orders
const STAGES = ["Order placed", "Confirmed", "Delivered"];
const STATUS_TEXT = { new: ["Order received", "We will phone you soon to confirm it."], confirmed: ["Order confirmed", "We are getting it ready for delivery."], delivered: ["Delivered", "Thank you for your order."], cancelled: ["Cancelled", "This order was cancelled."] };
function track(o) {
  if (o.status === "cancelled") return "";
  const at = { new: 0, confirmed: 1, delivered: 2 }[o.status];
  return `<ol class="track" aria-label="Order progress">${STAGES.map((s, i) => `<li class="${i < at ? "done" : i === at ? "now" : ""}" ${i === at ? 'aria-current="step"' : ""}><span class="dot" aria-hidden="true"></span>${s}</li>`).join("")}</ol>`;
}
async function viewOrders() {
  if (!me) { try { sessionStorage.setItem("wec.next", "orders"); } catch { /* none */ } return go("/shop/account", true); }
  document.title = `Your orders · ${BRAND}`;
  main.innerHTML = `<div class="wide"><h1 class="plain">Your Orders</h1><div class="boot"><div class="spin" role="img" aria-label="Loading"></div></div></div>`;
  let orders;
  try { orders = await api("GET", "/api/shop/my/orders"); } catch (e) { if (e.status === 401) { me = null; chrome(); return go("/shop/account", true); } main.innerHTML = `<div class="page"><div class="alert">${esc(e.message)}</div></div>`; return; }
  const open = (o) => o.status === "new" || o.status === "confirmed";
  const FILTERS = [["all", "All orders"], ["open", "Open orders"], ["delivered", "Delivered"], ["cancelled", "Cancelled"]];
  const draw = () => {
    const rows = orders.filter((o) => orderFilter === "all" || (orderFilter === "open" ? open(o) : o.status === orderFilter));
    $("#olist").innerHTML = rows.length ? rows.map((o) => {
      const [head, sub] = STATUS_TEXT[o.status];
      return `<article class="ord" data-o="${o.id}"><div class="ord-head"><div><small>Order placed</small><b>${longDate(o.created_at)}</b></div><div><small>Total</small><b>${money(o.total)}</b></div>
        <div class="hide-s"><small>Ship to</small><b>${esc(o.customer_name)}</b></div><div class="r"><small>Order #</small><b>${esc(o.order_no)}</b></div></div>
        <div class="ord-body"><div class="ord-main"><h2 class="ord-status ${o.status}">${head}</h2><p class="hint">${sub}</p>${track(o)}
          <ul class="olines">${o.items.map((l) => `<li>${picById(l.product_id, l.name)}<div><b>${esc(l.name)}</b><span class="hint">${l.qty} × ${money(l.price)}</span>
            ${l.product_id && product(l.product_id) && shop.open ? `<button type="button" class="link-btn blue" data-act="reorder-line" data-id="${l.product_id}" data-qty="${l.qty}">Buy it again</button>` : ""}</div></li>`).join("")}</ul></div>
          <div class="ord-side">${o.status === "new" ? `<button type="button" class="btn block" data-act="cancel-order" data-id="${o.id}">Cancel order</button>` : ""}
            ${o.items.some((l) => l.product_id && product(l.product_id)) && shop.open ? `<button type="button" class="btn block" data-act="reorder" data-id="${o.id}">Buy everything again</button>` : ""}
            ${shop.phone ? `<a class="btn block" href="${telHref(shop.phone)}">Call about this order</a>` : ""}</div></div></article>`;
    }).join("") : `<div class="empty"><h2>${orders.length ? "No orders here" : "You have not placed any orders yet"}</h2><p>${orders.length ? "Try another filter." : "When you order, it will appear here."}</p><a class="btn primary" href="/shop" data-nav>Start shopping</a></div>`;
    document.querySelectorAll("#ofilters button").forEach((b) => b.classList.toggle("on", b.dataset.f === orderFilter));
  };
  main.innerHTML = `<div class="wide"><h1 class="plain">Your Orders</h1>
    <div class="pills" id="ofilters" role="group" aria-label="Filter orders">${FILTERS.map(([k, l]) => `<button type="button" data-f="${k}">${l}${k === "all" ? ` (${orders.length})` : k === "open" ? ` (${orders.filter(open).length})` : ""}</button>`).join("")}</div><div id="olist"></div></div>`;
  $("#ofilters").addEventListener("click", (e) => { const b = e.target.closest("button[data-f]"); if (b) { orderFilter = b.dataset.f; draw(); } });
  main.__orders = orders; main.__redraw = (o) => { orders = o; main.__orders = o; draw(); };
  draw();
}

// ---------------------------------------------------------------- Your Account
function viewProfile() {
  if (!me) return go("/shop/account", true);
  document.title = `Your account · ${BRAND}`;
  main.innerHTML = `<div class="page"><h1 class="plain">Your Account</h1>
    <div class="tiles"><a class="tile" href="/shop/orders" data-nav><b>Your Orders</b><span>Track, cancel or buy again</span></a>
      <a class="tile" href="/shop/cart" data-nav><b>Your Cart</b><span>${count() ? plural(count(), "item", "items") + " waiting" : "Empty"}</span></a>
      <button class="tile" type="button" data-act="signout"><b>Sign out</b><span>Leave this account</span></button></div>
    <section class="box"><h2 class="step-h">Your details</h2><div id="alert1" class="alert" role="alert" hidden></div>
      <form id="pf" novalidate>
        <div class="two"><div class="field"><label for="name">Name</label><input class="input" id="name" name="name" autocomplete="name" value="${esc(me.name)}" required></div>
        <div class="field"><label for="phone">Mobile number</label><input class="input" id="phone" value="${esc(me.phone)}" disabled aria-describedby="ph-h"><span class="hint" id="ph-h">This is your sign-in. To change it, please phone us.</span></div></div>
        <div class="field"><label for="address">Delivery address</label><textarea class="input" id="address" name="address" rows="3" autocomplete="street-address">${esc(me.address)}</textarea></div>
        <div class="field"><label for="district">Town or district</label><input class="input" id="district" name="district" value="${esc(me.district)}"></div>
        <button class="btn primary" type="submit">Save details</button></form></section>
    <section class="box"><h2 class="step-h">Change password</h2><div id="alert2" class="alert" role="alert" hidden></div>
      <form id="pw" novalidate>
        <div class="field"><label for="current">Current password</label><input class="input" id="current" name="current" type="password" autocomplete="current-password" required></div>
        <div class="field"><label for="npw">New password</label><input class="input" id="npw" name="password" type="password" autocomplete="new-password" required aria-describedby="npw-h"><span class="hint" id="npw-h">At least 8 characters, with letters and numbers.</span></div>
        <button class="btn primary" type="submit">Change password</button></form></section></div>`;
  const show = (id, msg) => { const a = $(id); a.textContent = msg; a.hidden = false; a.classList.remove("okmsg"); };
  $("#pf").addEventListener("submit", async (ev) => {
    ev.preventDefault(); $("#alert1").hidden = true;
    const f = Object.fromEntries(new FormData(ev.target));
    try { me = (await api("PUT", "/api/shop/me", f)).customer; chrome(); const a = $("#alert1"); a.textContent = "Your details are saved."; a.classList.add("okmsg"); a.hidden = false; say("Details saved"); }
    catch (e) { show("#alert1", e.message); }
  });
  $("#pw").addEventListener("submit", async (ev) => {
    ev.preventDefault(); $("#alert2").hidden = true;
    const f = Object.fromEntries(new FormData(ev.target));
    try { await api("POST", "/api/shop/me/password", f); ev.target.reset(); const a = $("#alert2"); a.textContent = "Your password is changed."; a.classList.add("okmsg"); a.hidden = false; say("Password changed"); }
    catch (e) { show("#alert2", e.message); }
  });
}

// ---------------------------------------------------------------- the product sheet
// Tapping a product's picture or name opens its details: a large picture, the full description, the price and the same add / quantity buttons.
// On a phone it rises from the bottom like an app sheet; on a larger screen it is a centred panel.
const pview = $("#pview");
function sheetHtml(g) {
  const p = pick(g);
  return `<div class="pv-in" data-item="${g.item}">
    <button type="button" class="pv-x" data-act="close-view" aria-label="Close">×</button>
    ${pic(g)}
    <div class="pv-body">
      <h2 id="pv-name">${esc(g.name)}</h2>
      ${choose(g, "sheet")}
      <div class="price">${money(p.price)}</div>
      <p class="pv-desc">${g.description ? esc(g.description) : "No description yet. Phone us if you would like to know more."}</p>
      <p class="green">${ICON.cashSm} Pay in cash when your order arrives</p>
      <div class="add">${action(p)}</div>
      ${count() ? `<a class="btn gold block" href="/shop/cart" data-nav>View cart · ${money(total())}</a>` : ""}
    </div></div>`;
}
function openView(item) {
  const g = group(item); if (!g) return;
  pview.innerHTML = sheetHtml(g);
  if (!pview.open) pview.showModal();
}
// the sheet and the grid card behind it stay in step with the cart
function refreshView(item) {
  if (!pview.open) return;
  const g = group(item), slot = pview.querySelector(`[data-item="${item}"]`); if (!g || !slot) return;
  const keep = document.activeElement?.dataset?.act;
  pview.innerHTML = sheetHtml(g);
  (pview.querySelector(`[data-act="${keep}"]`) || pview.querySelector('[data-act="inc"]') || pview.querySelector('[data-act="add"]'))?.focus();
}
// a size or colour was picked: the price and the add button of that card (and of the open sheet) follow
function repick(item) {
  const g = group(item); if (!g) return;
  const p = pick(g), c = main.querySelector(`.card[data-item="${item}"]`);
  if (c) { c.querySelector(".price").textContent = money(p.price); c.querySelector(".add").innerHTML = action(p); c.querySelectorAll("input.pick").forEach((r) => { r.checked = r.value === String(p.id); }); }
  if (pview.open && pview.querySelector(`[data-item="${item}"]`)) { pview.innerHTML = sheetHtml(g); pview.querySelector("input.pick:checked")?.focus(); }
  say(`${g.name}: ${p.label}, ${money(p.price)}`);
}
// pull the sheet down to close it, as on an iPhone: only from the top of the sheet, and it springs back if not pulled far enough
let pull = null;
pview.addEventListener("touchstart", (e) => { pull = pview.scrollTop <= 0 && e.touches.length === 1 ? { y: e.touches[0].clientY, dy: 0 } : null; }, { passive: true });
pview.addEventListener("touchmove", (e) => {
  if (!pull) return;
  pull.dy = e.touches[0].clientY - pull.y;
  if (pull.dy > 0) { pview.style.transition = "none"; pview.style.transform = `translateY(${pull.dy}px)`; } else pull.dy = 0;
}, { passive: true });
pview.addEventListener("touchend", () => {
  if (!pull) return;
  const far = pull.dy > 110; pull = null;
  pview.style.transition = "transform .25s cubic-bezier(.2,.8,.2,1)"; pview.style.transform = far ? "translateY(100%)" : "";
  if (far) setTimeout(() => { pview.close(); pview.style.transform = ""; pview.style.transition = ""; }, 220);
});
pview.addEventListener("click", (e) => { if (e.target === pview) pview.close(); }); // a tap on the dim area behind the sheet closes it

// ---------------------------------------------------------------- routing
function route() {
  const p = location.pathname.replace(/\/+$/, "");
  return { "/shop/cart": "cart", "/shop/checkout": "checkout", "/shop/thanks": "thanks", "/shop/account": "account", "/shop/orders": "orders", "/shop/profile": "profile" }[p] || "list";
}
const VIEWS = { list: viewList, cart: viewCart, checkout: viewCheckout, thanks: viewThanks, account: viewAccount, orders: viewOrders, profile: viewProfile };
async function draw({ focus = false } = {}) {
  await VIEWS[route()]();
  chrome();
  if (!focus) return;
  window.scrollTo(0, 0);
  const h = main.querySelector("h1, h2"); // move focus to the new page's heading so a screen reader announces it
  if (h) { h.tabIndex = -1; h.focus({ preventScroll: true }); }
}
function go(path, replace = false) {
  history[replace ? "replaceState" : "pushState"]({}, "", path);
  return draw({ focus: true });
}
window.addEventListener("popstate", () => draw({ focus: true }));

// ---------------------------------------------------------------- clicks
function addToCart(id, qty) { cart[id] = Math.min(100, (cart[id] || 0) + qty); }
document.addEventListener("click", async (e) => {
  const thumb = e.target.closest(".grid .card .thumb"); // a tap on a card's picture opens the product sheet
  if (thumb) { openView(thumb.closest(".card").dataset.item); return; }
  const link = e.target.closest("a[data-nav]");
  if (link && !(e.ctrlKey || e.metaKey || e.shiftKey || e.button)) {
    e.preventDefault();
    if (pview.open) pview.close();
    if (link.hasAttribute("data-clear")) { query = ""; $("#hq").value = ""; }
    if (link.dataset.next) { try { sessionStorage.setItem("wec.next", link.dataset.next); } catch { /* none */ } }
    go(link.getAttribute("href")); return;
  }
  const b = e.target.closest("button[data-act]");
  if (!b) return;
  const act = b.dataset.act, id = b.dataset.id;
  if (act === "view") { openView(b.dataset.item); return; }
  if (act === "close-view") { pview.close(); return; }
  if (act === "signout") {
    await api("POST", "/api/shop/logout", {}).catch(() => {});
    me = null; say("Signed out"); go("/shop"); return;
  }
  if (act === "cancel-order") {
    if (!confirm("Cancel this order?")) return;
    try { await api("POST", `/api/shop/my/orders/${id}/cancel`, {}); main.__redraw(await api("GET", "/api/shop/my/orders")); say("Order cancelled"); }
    catch (err) { alert(err.message); main.__redraw(await api("GET", "/api/shop/my/orders").catch(() => main.__orders)); }
    return;
  }
  if (act === "reorder" || act === "reorder-line") {
    const lines = act === "reorder" ? main.__orders.find((o) => String(o.id) === id).items : [{ product_id: id, qty: Number(b.dataset.qty) }];
    let added = 0;
    for (const l of lines) if (l.product_id && product(l.product_id)) { addToCart(l.product_id, l.qty); added++; }
    save(); chrome(); say(`${plural(added, "item", "items")} added to your cart`);
    if (act === "reorder") go("/shop/cart");
    else { b.textContent = "Added to cart ✓"; b.disabled = true; }
    return;
  }
  const p = product(id);
  if (!p) return;
  chosen[p.item] = p.id;
  const was = cart[id] || 0;
  if (act === "add") cart[id] = 1;
  else if (act === "inc") cart[id] = Math.min(100, was + 1);
  else if (act === "dec") { if (was > 1) cart[id] = was - 1; else delete cart[id]; }
  else if (act === "remove") delete cart[id];
  save();
  say(cart[id] ? `${p.title}: ${cart[id]} in your cart` : `${p.title} removed from your cart`);
  if (route() === "list") { // only this card changes, so the page does not jump
    refreshView(p.item);
    const slot = main.querySelector(`.card[data-item="${p.item}"] .add`);
    if (slot) {
      slot.innerHTML = action(p); if (!pview.open) (slot.querySelector(`[data-act="inc"]`) || slot.querySelector("button"))?.focus();
      if (act === "add") { const c = slot.closest(".card"); c.classList.remove("added"); void c.offsetWidth; c.classList.add("added"); }
    }
    chrome();
  } else {
    const y = window.scrollY; await draw(); window.scrollTo(0, y);
    main.querySelector(`[data-p="${id}"] [data-act="inc"]`)?.focus();
  }
});

// a size or colour picked in a drop-down; and a category pill
document.addEventListener("change", (e) => { const s = e.target.closest("input.pick"); if (s) { chosen[s.dataset.item] = Number(s.value); repick(s.dataset.item); } });
document.addEventListener("click", (e) => { const c = e.target.closest("#cats button[data-cat]"); if (c) { cat = c.dataset.cat; redrawGrid(); } });

// the header gets a soft shadow once the page scrolls under it
const header = $(".bar");
const onScroll = () => header.classList.toggle("lifted", window.scrollY > 8);
window.addEventListener("scroll", onScroll, { passive: true }); onScroll();

// the header search: results appear as you type, and Enter (or the button) opens the results from any page
const hq = $("#hq");
hq.addEventListener("input", () => { query = hq.value.trim(); if (route() === "list") draw(); });
$("#hsearch").addEventListener("submit", (e) => { e.preventDefault(); query = hq.value.trim(); if (route() === "list") draw({ focus: true }); else go("/shop"); });

// ---------------------------------------------------------------- start
const meReady = api("GET", "/api/shop/me").then((r) => (me = r.customer)).catch(() => {}); // who is signed in, known before any page draws
async function refresh() {
  shop = await api("GET", "/api/shop/catalog");
  await meReady;
  // anything in the cart that is no longer on sale is dropped
  const gone = Object.keys(cart).filter((id) => !product(id));
  if (gone.length) { gone.forEach((id) => delete cart[id]); save(); }
  await draw();
}
// The home address shows the shop to everyone; someone already signed in to the staff system is sent on to it. (The staff sign-in cookie cannot be read here,
// so the server is asked. A visitor gets "no user" and stays; any failure also just leaves them in the shop.)
if (location.pathname === "/") api("GET", "/api/auth/state").then((s) => { if (s.user) location.replace("/home"); }).catch(() => {});
refresh().catch((e) => {
  main.innerHTML = `<div class="page"><div class="empty"><h2>The shop could not load</h2><p>Please check your internet connection and try again.</p><button class="btn primary" id="retry" type="button">Try again</button><p class="hint">${esc(e.message)}</p></div></div>`;
  $("#retry").onclick = () => location.reload();
});
