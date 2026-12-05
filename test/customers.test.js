// Customer accounts for the shop: sign up, sign in, own orders only, and no way into the staff system.
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const auth = require("../auth");
const sc = require("../shopcatalog");
const recovery = require("../recovery");
const { createServer } = require("../server");

async function setup() {
  const d = await db.open(":memory:");
  await auth.setup(d, { username: "owner", full_name: "Owner", password: "owner-pass-1" });
  const made = await sc.save(d, null, { name: "Vim", category: "Home", variants: [{ label: "", cost: 20000, price: 50000 }] }, "owner");
  const vim = { id: (await sc.list(d)).items.find((i) => i.id === made.id).variants[0].id, item: made.id };
  const srv = createServer(d).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const call = (method, p, body, cookie) => fetch(base + p, {
    method, body: body && JSON.stringify(body), redirect: "manual",
    headers: { "Content-Type": "application/json", "X-Requested-With": "fetch", ...(cookie ? { Cookie: cookie } : {}) },
  });
  return { d, vim, srv, call };
}
const kala = { name: "Kala Devi", phone: "077 123 4567", password: "kala-pass-1", password2: "kala-pass-1" };
const ship = { name: "Kala Devi", phone: "0771234567", address: "12 Stanly Road, Jaffna", district: "Jaffna" };
const cookieOf = (r) => r.headers.get("set-cookie").split(";")[0];

test("a customer can create an account, and the same number cannot be used twice", async () => {
  const { srv, call } = await setup();
  try {
    assert.equal((await call("POST", "/api/shop/register", { ...kala, password2: "different-1" })).status, 400);
    assert.equal((await call("POST", "/api/shop/register", { ...kala, password: "short1", password2: "short1" })).status, 400);
    assert.equal((await call("POST", "/api/shop/register", { ...kala, password: "onlyletters", password2: "onlyletters" })).status, 400);
    assert.equal((await call("POST", "/api/shop/register", { ...kala, website: "http://spam" })).status, 400, "the hidden field");
    const r = await call("POST", "/api/shop/register", kala);
    assert.equal(r.status, 200);
    const set = r.headers.get("set-cookie");
    assert.match(set, /^csid=[0-9a-f]{64};/);
    assert.match(set, /HttpOnly/);
    assert.match(set, /SameSite=Strict/);
    const body = await r.json();
    assert.equal(body.customer.phone, "0771234567");
    assert.equal(JSON.stringify(body).includes("password"), false);
    const again = await call("POST", "/api/shop/register", { ...kala, phone: "+94 77 123 4567".replace("+94 ", "0") });
    assert.equal(again.status, 409);
  } finally { srv.close(); }
});

test("sign in, sign out and the wrong password", async () => {
  const { srv, call } = await setup();
  try {
    await call("POST", "/api/shop/register", kala);
    const bad = await call("POST", "/api/shop/login", { phone: kala.phone, password: "wrong-pass-1" });
    const unknown = await call("POST", "/api/shop/login", { phone: "0779999999", password: "wrong-pass-1" });
    assert.equal(bad.status, 401);
    assert.equal(unknown.status, 401);
    assert.equal((await bad.json()).error, (await unknown.json()).error, "an unknown number looks the same as a wrong password");
    const ok = await call("POST", "/api/shop/login", { phone: "077-123-4567", password: kala.password });
    assert.equal(ok.status, 200);
    const csid = cookieOf(ok);
    assert.equal((await (await call("GET", "/api/shop/me", null, csid)).json()).customer.name, "Kala Devi");
    assert.equal((await (await call("GET", "/api/shop/me")).json()).customer, null);
    await call("POST", "/api/shop/logout", {}, csid);
    assert.equal((await (await call("GET", "/api/shop/me", null, csid)).json()).customer, null, "the old cookie stops working");
  } finally { srv.close(); }
});

test("ten wrong passwords lock the account for a while, even for the right password", async () => {
  const { srv, call } = await setup();
  try {
    await call("POST", "/api/shop/register", kala);
    for (let i = 0; i < 10; i++) assert.equal((await call("POST", "/api/shop/login", { phone: kala.phone, password: `nope-pass-${i}` })).status, 401);
    assert.equal((await call("POST", "/api/shop/login", { phone: kala.phone, password: kala.password })).status, 429);
  } finally { srv.close(); }
});

test("an order placed while signed in belongs to the account; each customer sees only their own", async () => {
  const { srv, call, vim, d } = await setup();
  try {
    const a = cookieOf(await call("POST", "/api/shop/register", kala));
    const b = cookieOf(await call("POST", "/api/shop/register", { name: "Ravi Kumar", phone: "0712223334", password: "ravi-pass-1", password2: "ravi-pass-1" }));
    const item = [{ product_id: vim.id, qty: 2 }];
    assert.equal((await call("POST", "/api/shop/orders", { ...ship, items: item }, a)).status, 200);
    assert.equal((await call("POST", "/api/shop/orders", { ...ship, items: item })).status, 200, "a guest can still order");
    const mine = await (await call("GET", "/api/shop/my/orders", null, a)).json();
    assert.equal(mine.length, 1);
    assert.equal(mine[0].total, 100000);
    assert.equal(mine[0].items[0].name, "Vim");
    assert.equal((await (await call("GET", "/api/shop/me", null, a)).json()).customer.address, ship.address, "the first order's address is kept for next time");
    for (const k of ["staff_note", "updated_by", "created_by", "customer_id"]) assert.equal(k in mine[0], false, `${k} is for the office only`);
    assert.equal((await (await call("GET", "/api/shop/my/orders", null, b)).json()).length, 0);
    assert.equal((await call("GET", "/api/shop/my/orders")).status, 401);
    // the office still sees all of them
    assert.equal((await d.all("SELECT id FROM shop_orders")).length, 2);
    // ... and customer B cannot cancel A's order
    assert.equal((await call("POST", `/api/shop/my/orders/${mine[0].id}/cancel`, {}, b)).status, 404);
  } finally { srv.close(); }
});

test("a customer may cancel only an order the office has not confirmed", async () => {
  const { srv, call, vim, d } = await setup();
  try {
    const a = cookieOf(await call("POST", "/api/shop/register", kala));
    const item = [{ product_id: vim.id, qty: 1 }];
    await call("POST", "/api/shop/orders", { ...ship, items: item }, a);
    await call("POST", "/api/shop/orders", { ...ship, items: item }, a);
    const [second, first] = await (await call("GET", "/api/shop/my/orders", null, a)).json();
    assert.equal((await call("POST", `/api/shop/my/orders/${first.id}/cancel`, {}, a)).status, 200);
    assert.equal((await call("POST", `/api/shop/my/orders/${first.id}/cancel`, {}, a)).status, 409, "already cancelled");
    await d.run("UPDATE shop_orders SET status = 'confirmed' WHERE id = ?", second.id);
    assert.equal((await call("POST", `/api/shop/my/orders/${second.id}/cancel`, {}, a)).status, 409, "confirmed orders are changed by phone");
    const row = await d.get("SELECT status, staff_note FROM shop_orders WHERE id = ?", first.id);
    assert.deepEqual([row.status, row.staff_note], ["cancelled", "Cancelled by the customer"]);
  } finally { srv.close(); }
});

test("a customer cookie opens nothing in the staff system, and a staff cookie is not a customer", async () => {
  const { srv, call } = await setup();
  try {
    const a = cookieOf(await call("POST", "/api/shop/register", kala));
    const sid = a.replace("csid=", "sid=");
    for (const path of ["/api/orders", "/api/users", "/api/backup", "/api/cashbook", "/api/products"]) {
      assert.equal((await call("GET", path, null, a)).status, 401, path);
      assert.equal((await call("GET", path, null, sid)).status, 401, `${path} with the token as a staff cookie`);
    }
    const staff = cookieOf(await call("POST", "/api/auth/login", { username: "owner", password: "owner-pass-1" }));
    assert.equal((await (await call("GET", "/api/shop/me", null, staff)).json()).customer, null);
    assert.equal((await call("GET", "/api/shop/my/orders", null, staff)).status, 401);
    // a customer's password never works as a staff password
    assert.equal((await call("POST", "/api/auth/login", { username: "0771234567", password: kala.password })).status, 401);
  } finally { srv.close(); }
});

test("profile: change the address and the password", async () => {
  const { srv, call } = await setup();
  try {
    const a = cookieOf(await call("POST", "/api/shop/register", kala));
    const up = await (await call("PUT", "/api/shop/me", { address: "5 Hospital Road", district: "Jaffna" }, a)).json();
    assert.equal(up.customer.address, "5 Hospital Road");
    assert.equal((await (await call("GET", "/api/shop/me", null, a)).json()).customer.district, "Jaffna");
    assert.equal((await call("POST", "/api/shop/me/password", { current: "not-it-9", password: "brand-new-9" }, a)).status, 400);
    assert.equal((await call("POST", "/api/shop/me/password", { current: kala.password, password: "brand-new-9" }, a)).status, 200);
    assert.equal((await call("POST", "/api/shop/login", { phone: kala.phone, password: kala.password })).status, 401);
    assert.equal((await call("POST", "/api/shop/login", { phone: kala.phone, password: "brand-new-9" })).status, 200);
  } finally { srv.close(); }
});

test("customer password hashes are kept out of the backup", async () => {
  const { srv, call, d } = await setup();
  try {
    await call("POST", "/api/shop/register", kala);
    const all = JSON.stringify(await recovery.exportAll(d));
    assert.match(all, /Kala Devi/, "the customer is in the backup");
    assert.equal(all.includes("scrypt$"), false, "but no password hash is");
  } finally { srv.close(); }
});
