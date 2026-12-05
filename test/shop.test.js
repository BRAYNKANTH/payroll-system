// The public shop: what customers see, how an order is checked and saved, and what the office may do with it.
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const auth = require("../auth");
const shop = require("../shop");
const sc = require("../shopcatalog");
const { createServer } = require("../server");

// A shop item with one price and no size choice. `id` is the variant (what a customer buys), `item` is the catalogue item (what has the picture).
async function addItem(d, name, price) {
  const { id } = await sc.save(d, null, { name, category: "Test", variants: [{ label: "", cost: 10000, price }] }, "owner");
  const v = await d.get("SELECT id FROM shop_variants WHERE item_id = ?", id);
  return { id: Number(v.id), item: id, name, price };
}
// Change an item's price, hide it, or describe it.
const revise = (d, it, patch = {}, price = it.price) => sc.save(d, it.item, { name: it.name, category: "Test", ...patch, variants: [{ id: it.id, label: "", cost: 10000, price }] }, "owner");

async function setup() {
  const d = await db.open(":memory:");
  await auth.setup(d, { username: "owner", full_name: "Owner", password: "owner-pass-1" });
  const vim = await addItem(d, "Vim", 50000);
  const shine = await addItem(d, "Shine", 125050);
  return { d, vim, shine };
}
const customer = { name: "Kala Devi", phone: "077 123 4567", address: "12 Stanly Road, Jaffna", district: "Jaffna" };
// a 1x1 JPEG header is enough for the type check
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60)]).toString("base64");

test("only the admin may work with shop orders", () => {
  assert.ok(auth.can({ role: "admin" }, "manage_orders"));
  for (const role of ["coacher", "manager", "staff"]) assert.ok(!auth.can({ role }, "manage_orders"), role);
});

test("the catalog lists the shop's own active items with their prices, and never a cost", async () => {
  const { d, vim, shine } = await setup();
  let c = await shop.catalog(d);
  assert.deepEqual(c.products.map((p) => [p.name, p.price]), [["Shine", 125050], ["Vim", 50000]].sort((a, b) => a[0].localeCompare(b[0])));
  assert.equal(JSON.stringify(c).includes("cost"), false);
  await revise(d, vim, { description: "  Dish wash  ", active: false });
  await revise(d, shine, { active: false });
  c = await shop.catalog(d);
  assert.equal(c.products.length, 0, "hidden items are not shown");
  await revise(d, vim, { description: "  Dish wash  ", active: true });
  c = await shop.catalog(d);
  assert.deepEqual(c.products.map((p) => [p.name, p.description]), [["Vim", "Dish wash"]]);
  assert.equal(c.open, true);
});

test("the distributors' products never appear in the shop, and shop items never appear in the payroll products", async () => {
  const { d } = await setup();
  await require("../products").create(d, { name: "Payroll Only", list_price: 100, cost_price: 50 }, "owner");
  assert.equal((await shop.catalog(d)).products.some((p) => p.name === "Payroll Only"), false);
  assert.equal((await require("../products").list(d)).some((p) => p.name === "Vim"), false);
});

test("an item with sizes sells each size at its own price; the title names the size", async () => {
  const { d } = await setup();
  const { id } = await sc.save(d, null, { name: "Garden Hose", category: "Garden", variants: [{ label: "50 ft", cost: 100000, price: 250000 }, { label: "100 ft", cost: 180000, price: 450000 }] }, "owner");
  const c = await shop.catalog(d);
  const hose = c.products.filter((p) => p.item === id);
  assert.deepEqual(hose.map((p) => [p.label, p.title, p.price]), [["50 ft", "Garden Hose (50 ft)", 250000], ["100 ft", "Garden Hose (100 ft)", 450000]]);
  const r = await shop.placeOrder(d, { ...customer, items: [{ product_id: hose[1].id, qty: 2 }] });
  assert.equal(r.total, 900000);
  assert.equal((await shop.listOrders(d))[0].items[0].name, "Garden Hose (100 ft)");
});

test("an order takes its prices from the products, never from the customer", async () => {
  const { d, vim, shine } = await setup();
  const r = await shop.placeOrder(d, { ...customer, items: [{ product_id: vim.id, qty: 2, price: 1 }, { product_id: shine.id, qty: 1 }, { product_id: vim.id, qty: 1 }] });
  assert.equal(r.total, 3 * 50000 + 125050);
  assert.match(r.order_no, /^WEC-\d{4}$/);
  const [o] = await shop.listOrders(d);
  assert.deepEqual([o.status, o.phone, o.customer_name, o.total], ["new", "0771234567", "Kala Devi", r.total]);
  assert.deepEqual(o.items.map((l) => [l.name, l.qty, l.price]), [["Vim", 3, 50000], ["Shine", 1, 125050]]);
  // changing the product price later does not change the old order
  await revise(d, vim, {}, 90000);
  assert.equal((await shop.listOrders(d))[0].total, r.total);
  assert.deepEqual(await shop.counts(d), { new: 1, confirmed: 0, delivered: 0, cancelled: 0 });
});

test("a bad order is refused with a plain message and saves nothing", async () => {
  const { d, vim } = await setup();
  const ok = { ...customer, items: [{ product_id: vim.id, qty: 1 }] };
  await assert.rejects(() => shop.placeOrder(d, { ...ok, items: [] }), /cart is empty/);
  await assert.rejects(() => shop.placeOrder(d, { ...ok, name: "K" }), /your name/);
  await assert.rejects(() => shop.placeOrder(d, { ...ok, phone: "12ab" }), /phone number/);
  await assert.rejects(() => shop.placeOrder(d, { ...ok, address: "x" }), /delivery address/);
  await assert.rejects(() => shop.placeOrder(d, { ...ok, items: [{ product_id: vim.id, qty: 0 }] }), /quantities/);
  await assert.rejects(() => shop.placeOrder(d, { ...ok, items: [{ product_id: vim.id, qty: 101 }] }), /up to 100/);
  await assert.rejects(() => shop.placeOrder(d, { ...ok, items: [{ product_id: 9999, qty: 1 }] }), /no longer available/);
  await revise(d, vim, { active: false });
  await assert.rejects(() => shop.placeOrder(d, ok), /no longer available/);
  assert.equal((await shop.listOrders(d)).length, 0);
});

test("a closed shop takes no orders; a robot's hidden field saves nothing; one phone cannot flood the office", async () => {
  const { d, vim } = await setup();
  const ok = { ...customer, items: [{ product_id: vim.id, qty: 1 }] };
  const bot = await shop.placeOrder(d, { ...ok, website: "http://spam" });
  assert.equal(bot.total, 0);
  assert.equal((await shop.listOrders(d)).length, 0);
  for (let i = 0; i < 5; i++) await shop.placeOrder(d, ok);
  await assert.rejects(() => shop.placeOrder(d, ok), (e) => e.status === 429);
  await shop.placeOrder(d, { ...ok, phone: "0779999999" }); // another customer is fine
  const { d: d2, vim: v2 } = await setup();
  await require("../service").updateSettings(d2, { shop_open: false }, "owner");
  await assert.rejects(() => shop.placeOrder(d2, { ...customer, items: [{ product_id: v2.id, qty: 1 }] }), /not taking orders/);
  assert.equal((await shop.catalog(d2)).open, false);
});

test("the office moves an order through its stages, and each change is in the audit trail", async () => {
  const { d, vim } = await setup();
  const r = await shop.placeOrder(d, { ...customer, items: [{ product_id: vim.id, qty: 1 }] });
  const id = (await shop.listOrders(d))[0].id;
  await shop.setOrderStatus(d, id, { status: "confirmed" }, "owner");
  await shop.setOrderStatus(d, id, { status: "cancelled", staff_note: "Customer asked to cancel" }, "owner");
  const [o] = await shop.listOrders(d, { status: "cancelled" });
  assert.deepEqual([o.order_no, o.status, o.staff_note, o.updated_by], [r.order_no, "cancelled", "Customer asked to cancel", "owner"]);
  assert.equal((await shop.listOrders(d, { status: "new" })).length, 0);
  await assert.rejects(() => shop.setOrderStatus(d, id, { status: "shipped" }, "owner"), /Unknown status/);
  await assert.rejects(() => shop.setOrderStatus(d, 9999, { status: "new" }, "owner"), /not found/);
  const trail = await d.all("SELECT action, changed_by FROM audit_log WHERE table_name = 'shop_orders' ORDER BY id");
  assert.deepEqual(trail.map((t) => [t.action, t.changed_by]), [["create", "shop"], ["update", "owner"], ["update", "owner"]]);
});

test("the office can correct an open order: details, quantities, prices and products; the total follows", async () => {
  const { d, vim, shine } = await setup();
  await shop.placeOrder(d, { ...customer, items: [{ product_id: vim.id, qty: 2 }] });
  const id = (await shop.listOrders(d))[0].id;
  assert.equal((await shop.listOrders(d))[0].has_account, false, "a guest order");
  // change the phone and address, raise Vim to 3, add Shine at today's price
  await revise(d, vim, {}, 90000); // the old line must keep the price it was ordered at
  await shop.editOrder(d, id, { phone: "071 222 3334", address: "5 Hospital Road, Jaffna", items: [{ product_id: vim.id, qty: 3 }, { product_id: shine.id, qty: 1 }] }, "owner");
  let [o] = await shop.listOrders(d);
  assert.deepEqual([o.phone, o.address, o.total], ["0712223334", "5 Hospital Road, Jaffna", 3 * 50000 + 125050]);
  assert.deepEqual(o.items.map((l) => [l.name, l.qty, l.price]), [["Vim", 3, 50000], ["Shine", 1, 125050]]);
  // a typed price (a discount) is honoured; a line can be dropped but not all of them
  await shop.editOrder(d, id, { items: [{ product_id: shine.id, qty: 2, price: 100000 }] }, "owner");
  [o] = await shop.listOrders(d);
  assert.deepEqual([o.total, o.items.length], [200000, 1]);
  await assert.rejects(() => shop.editOrder(d, id, { items: [] }, "owner"), /at least one product/);
  await assert.rejects(() => shop.editOrder(d, id, { items: [{ product_id: shine.id, qty: 0 }] }, "owner"), /Quantities/);
  await assert.rejects(() => shop.editOrder(d, id, { items: [{ product_id: 9999, qty: 1 }] }, "owner"), /not available/);
  await assert.rejects(() => shop.editOrder(d, id, { phone: "12ab" }, "owner"), /phone number/);
  assert.equal((await shop.listOrders(d))[0].total, 200000, "a refused edit changes nothing");
  // only open orders can be edited
  await shop.setOrderStatus(d, id, { status: "delivered" }, "owner");
  await assert.rejects(() => shop.editOrder(d, id, { note: "x" }, "owner"), /delivered order cannot/);
  await shop.setOrderStatus(d, id, { status: "cancelled" }, "owner");
  await assert.rejects(() => shop.editOrder(d, id, { note: "x" }, "owner"), /back as new/);
  await assert.rejects(() => shop.editOrder(d, 9999, {}, "owner"), /not found/);
  const trail = await d.all("SELECT action, changed_by FROM audit_log WHERE table_name = 'shop_orders' ORDER BY id");
  assert.ok(trail.filter((t) => t.action === "update" && t.changed_by === "owner").length >= 2, "each edit is in the audit trail");
});

test("HTTP: editing an order needs the admin, and an account order is marked", async () => {
  const { d, vim } = await setup();
  const srv = createServer(d).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = (method, p, body, cookie) => fetch(base + p, { method, body: body && JSON.stringify(body), headers: { "Content-Type": "application/json", "X-Requested-With": "fetch", ...(cookie ? { Cookie: cookie } : {}) } });
  try {
    const reg = await call("POST", "/api/shop/register", { name: "Kala Devi", phone: "0771234567", password: "kala-pass-1", password2: "kala-pass-1" });
    const csid = reg.headers.get("set-cookie").split(";")[0];
    await call("POST", "/api/shop/orders", { ...customer, items: [{ product_id: vim.id, qty: 1 }] }, csid);
    await call("POST", "/api/shop/orders", { ...customer, items: [{ product_id: vim.id, qty: 1 }] });
    assert.equal((await call("PUT", "/api/orders/1/edit", { note: "x" })).status, 401);
    assert.equal((await call("PUT", "/api/orders/1/edit", { note: "x" }, csid)).status, 401, "a customer cannot edit orders");
    const sid = (await call("POST", "/api/auth/login", { username: "owner", password: "owner-pass-1" })).headers.get("set-cookie").split(";")[0];
    const list = await (await call("GET", "/api/orders", null, sid)).json();
    assert.deepEqual(list.map((o) => o.has_account).sort(), [false, true]);
    const mine = list.find((o) => o.has_account);
    assert.equal((await call("PUT", `/api/orders/${mine.id}/edit`, { items: [{ product_id: vim.id, qty: 4 }] }, sid)).status, 200);
    const seen = await (await call("GET", "/api/shop/my/orders", null, csid)).json();
    assert.equal(seen[0].total, 4 * 50000, "the customer sees the corrected order");
    assert.equal("has_account" in seen[0], false);
  } finally { srv.close(); }
});

test("an item's photo must be a real JPEG, PNG or WebP, and only shows while the item is on sale", async () => {
  const { d, vim } = await setup();
  await assert.rejects(() => shop.setImage(d, vim.item, { data: Buffer.from("not a picture at all").toString("base64") }, "owner"), /not a JPEG/);
  await assert.rejects(() => shop.setImage(d, vim.item, { data: "" }, "owner"), /Choose a picture/);
  await shop.setImage(d, vim.item, { data: "data:image/jpeg;base64," + JPEG }, "owner");
  assert.ok((await shop.catalog(d)).products.find((p) => p.name === "Vim").image, "the catalog says the item has a photo");
  const img = await shop.image(d, vim.item);
  assert.equal(img.type, "image/jpeg");
  assert.equal(img.file[0], 0xff);
  assert.equal((await sc.list(d)).items.find((i) => i.name === "Vim").has_image, true);
  await revise(d, vim, { active: false });
  await assert.rejects(() => shop.image(d, vim.item), /No picture/);
  await shop.removeImage(d, vim.item, "owner");
  assert.equal((await sc.list(d)).items.find((i) => i.name === "Vim").has_image, false);
});

test("selling price: the cost plus the margin on top of it, rounded up to the next Rs 10", () => {
  assert.equal(sc.sellingPrice(100000), 160000);   // Rs 1,000 + 60% -> Rs 1,600
  assert.equal(sc.sellingPrice(123400), 198000);   // Rs 1,234 -> 1,974.40 -> up to 1,980
  assert.equal(sc.sellingPrice(72500), 116000);    // Rs 725 -> 1,160
  assert.equal(sc.sellingPrice(49500), 79200 + 800); // Rs 495 -> 792 -> up to 800
  assert.equal(sc.sellingPrice(100000, 50), 150000);
  assert.throws(() => sc.sellingPrice(0), /cost/);
  assert.throws(() => sc.sellingPrice(100000, 1001), /margin/);
});

test("the admin's catalogue: save, change sizes keeping their ids, hide, delete; bulk load all-or-nothing", async () => {
  const { d } = await setup();
  // a price left out is worked out from the cost at the shop's margin (60%)
  const a = await sc.save(d, null, { name: "Torch", category: "Lights", variants: [{ label: "", cost: 100000 }] }, "owner");
  let l = await sc.list(d);
  const torch = l.items.find((i) => i.id === a.id);
  assert.deepEqual([torch.variants[0].cost, torch.variants[0].price, l.margin], [100000, 160000, 60]);
  // a size can be added and renamed; one that is sent back keeps its id
  await sc.save(d, a.id, { name: "Torch", category: "Lights", variants: [{ id: torch.variants[0].id, label: "Small", cost: 100000 }, { label: "Large", cost: 200000, price: 520000 }] }, "owner");
  l = await sc.list(d);
  const two = l.items.find((i) => i.id === a.id).variants;
  assert.deepEqual(two.map((v) => [v.label, v.price]), [["Small", 160000], ["Large", 520000]]);
  assert.equal(two[0].id, torch.variants[0].id);
  await assert.rejects(() => sc.save(d, a.id, { name: "Torch", variants: [{ label: "A", price: 1000 }, { label: "a", price: 2000 }] }, "owner"), /twice/);
  await assert.rejects(() => sc.save(d, null, { name: "Vim", variants: [{ label: "", price: 1000 }] }, "owner"), /same name|already/);
  await assert.rejects(() => sc.save(d, null, { name: "Xy", variants: [] }, "owner"), /at least one price/);
  await assert.rejects(() => sc.save(d, null, { name: "Two", variants: [{ label: "", price: 1000 }, { label: "Big", price: 2000 }] }, "owner"), /each needs a size/);
  // bulk load: updates an item of the same name, adds the rest; one bad row saves nothing
  const r = await sc.load(d, [{ name: "vim", category: "Home", variants: [{ label: "", cost: 20000 }] }, { name: "Lamp", variants: [{ label: "", cost: 50000 }] }], "owner");
  assert.deepEqual([r.created, r.updated], [1, 1]);
  assert.equal((await sc.list(d)).items.filter((i) => i.name.toLowerCase() === "vim").length, 1);
  const before = (await sc.list(d)).items.length;
  await assert.rejects(() => sc.load(d, [{ name: "Fine", variants: [{ label: "", cost: 1000 }] }, { name: "Bad", variants: [] }], "owner"), /at least one price/);
  assert.equal((await sc.list(d)).items.length, before, "nothing from a refused file was saved");
  // delete: the item goes, an old order keeps its name and price
  const vim = (await sc.list(d)).items.find((i) => i.name.toLowerCase() === "vim");
  await shop.placeOrder(d, { ...customer, items: [{ product_id: vim.variants[0].id, qty: 1 }] });
  await sc.remove(d, vim.id, "owner");
  assert.equal((await shop.listOrders(d))[0].items[0].name.toLowerCase(), "vim");
});

test("an item with no price yet is kept but never sold; once priced it appears", async () => {
  const { d } = await setup();
  const a = await sc.save(d, null, { name: "Sofa Cover", category: "Home", variants: [{ label: "", cost: null }] }, "owner");
  assert.equal((await shop.catalog(d)).products.some((p) => p.name === "Sofa Cover"), false, "an unpriced item is not in the shop");
  const row = (await sc.list(d)).items.find((i) => i.id === a.id);
  assert.deepEqual([row.variants[0].cost, row.variants[0].price], [null, null]);
  // a size that has a price is sold; the one without is not
  await sc.save(d, a.id, { name: "Sofa Cover", variants: [{ id: row.variants[0].id, label: "Small", cost: 100000 }, { label: "Large" }] }, "owner");
  const shown = (await shop.catalog(d)).products.filter((p) => p.name === "Sofa Cover");
  assert.deepEqual(shown.map((p) => [p.label, p.price]), [["Small", 160000]]);
  const large = (await sc.list(d)).items.find((i) => i.id === a.id).variants.find((v) => v.label === "Large");
  await assert.rejects(() => shop.placeOrder(d, { ...customer, items: [{ product_id: large.id, qty: 1 }] }), /./);
});

test("an item can name its choices (Size, Colour ...) and each item has as many as it needs", async () => {
  const { d } = await setup();
  await sc.save(d, null, { name: "Cap", category: "Wear", option_name: "Colour", variants: [{ label: "Red", price: 100000 }, { label: "Blue", price: 100000 }] }, "owner");
  await sc.save(d, null, { name: "Shoe", category: "Wear", option_name: "Size", variants: [38, 39, 40, 41].map((n) => ({ label: String(n), price: 500000 })) }, "owner");
  const p = (await shop.catalog(d)).products;
  assert.deepEqual([...new Set(p.filter((x) => x.name === "Cap").map((x) => x.option_name))], ["Colour"]);
  assert.equal(p.filter((x) => x.name === "Cap").length, 2);
  assert.equal(p.filter((x) => x.name === "Shoe").length, 4);
  assert.equal((await sc.list(d)).items.find((i) => i.name === "Shoe").option_name, "Size");
});

test("HTTP: the catalogue pages are for the admin only", async () => {
  const { d } = await setup();
  const srv = createServer(d).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = (method, p, body, cookie) => fetch(base + p, { method, body: body && JSON.stringify(body), headers: { "Content-Type": "application/json", "X-Requested-With": "fetch", ...(cookie ? { Cookie: cookie } : {}) } });
  try {
    assert.equal((await call("GET", "/api/shop-items")).status, 401);
    assert.equal((await call("POST", "/api/shop-items", { name: "Hack", variants: [{ label: "", price: 100 }] })).status, 401);
    const sid = (await call("POST", "/api/auth/login", { username: "owner", password: "owner-pass-1" })).headers.get("set-cookie").split(";")[0];
    const made = await (await call("POST", "/api/shop-items", { name: "Kettle", category: "Kitchen", variants: [{ label: "", cost: 100000 }] }, sid)).json();
    const l = await (await call("GET", "/api/shop-items", null, sid)).json();
    assert.equal(l.items.find((i) => i.id === made.id).variants[0].price, 160000);
    assert.equal((await call("PUT", `/api/shop-items/${made.id}/image`, { data: "data:image/jpeg;base64," + JPEG }, sid)).status, 200);
    assert.equal((await call("DELETE", `/api/shop-items/${made.id}`, null, sid)).status, 200);
  } finally { srv.close(); }
});

test("HTTP: the shop is open to everyone, orders are for the admin, / follows the sign-in", async () => {
  const { d, vim } = await setup();
  const srv = createServer(d).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = (method, p, body, cookie, header = true) => fetch(base + p, {
    method, body: body && JSON.stringify(body), redirect: "manual",
    headers: { "Content-Type": "application/json", ...(header ? { "X-Requested-With": "fetch" } : {}), ...(cookie ? { Cookie: cookie } : {}) },
  });
  try {
    // no sign-in needed to look and to order
    const cat = await (await call("GET", "/api/shop/catalog")).json();
    assert.equal(cat.products.length, 2);
    assert.equal(JSON.stringify(cat).includes("cost"), false, "the purchase price never reaches the customer");
    const made = await call("POST", "/api/shop/orders", { ...customer, items: [{ product_id: vim.id, qty: 2 }] });
    assert.equal(made.status, 200);
    assert.equal((await call("POST", "/api/shop/orders", { ...customer, items: [{ product_id: vim.id, qty: 2 }] }, null, false)).status, 403, "a forged cross-site post is refused");
    // the office side needs the admin
    assert.equal((await call("GET", "/api/orders")).status, 401);
    const login = await call("POST", "/api/auth/login", { username: "owner", password: "owner-pass-1" });
    const sid = login.headers.get("set-cookie").split(";")[0];
    const list = await (await call("GET", "/api/orders", null, sid)).json();
    assert.equal(list.length, 1);
    assert.equal((await call("PUT", `/api/orders/${list[0].id}`, { status: "confirmed" }, sid)).status, 200);
    assert.equal((await (await call("GET", "/api/orders/counts", null, sid)).json()).confirmed, 1);
    // pages: a visitor gets the shop at /, a signed-in person gets the system; /login and /shop/* are fixed
    const page = async (p, cookie) => (await (await call("GET", p, null, cookie)).text());
    assert.match(await page("/"), /<title>Shop/);
    assert.match(await page("/", sid), /<title>Payroll/);
    assert.match(await page("/shop"), /<title>Shop/);
    assert.match(await page("/shop/cart", sid), /<title>Shop/);
    assert.match(await page("/login"), /<title>Payroll/);
    assert.match(await page("/home"), /<title>Payroll/); // where the shop sends a signed-in person on the host
    assert.match(await page("/employees"), /<title>Payroll/);
  } finally { srv.close(); }
});
