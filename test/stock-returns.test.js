// The evening return: a seller hands unsold pieces back to the hub, so the next morning starts from what the hub holds.
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const svc = require("../service");
const auth = require("../auth");
const products = require("../products");
const pos = require("../pos");
const sales = require("../sales");
const damage = require("../damage");
const recovery = require("../recovery");

const seller = { pay_scheme: "tiered", target: 100000, basic_pay: 25000, commission_rate: 0.3, base_commission_rate: 0.25, food_per_day: 0, food_min_days: 0, security_deduction_rule: "none" };
const ADMIN = { username: "admin" };
const COACH = { username: "coach1", hub: "H1" };
const today = () => sales.today();

async function setup() {
  const d = await db.open(":memory:");
  await auth.setup(d, { username: "admin", full_name: "Admin", password: "admin12345" });
  await svc.createEntry(d, "hubs", { code: "H1", name: "Hub 1" }, "admin");
  await svc.createEntry(d, "hubs", { code: "H2", name: "Hub 2" }, "admin");
  const add = (id, hub) => svc.createEntry(d, "staff", { employee_id: id, name: `Name ${id}`, hub, staff_level: "distributor", bank_account_no: "1111" + id.replace(/\D/g, "").padStart(4, "0"), ...seller }, "admin");
  await add("D1", "H1"); await add("D2", "H1"); await add("D9", "H2");
  const shine = Number((await products.create(d, { name: "Shine", list_price: 850, cost_price: 300 }, "admin")).id);
  await products.addStock(d, shine, { qty: 1000 }, "admin");
  await pos.giveToHub(d, ADMIN, { hub: "H1", lines: [{ product_id: shine, qty: 100 }] });
  await pos.give(d, COACH, { employee_id: "D1", lines: [{ product_id: shine, qty: 30 }] }, "H1");
  await pos.give(d, COACH, { employee_id: "D2", lines: [{ product_id: shine, qty: 20 }] }, "H1");
  await pos.sell(d, { username: "seller", employee_id: "D1" }, { product_id: shine, qty: 12 });
  return { d, shine };
}
const pool = async (d, id) => (await pos.poolOf(d, "H1")).get(String(id)).left;
const held = async (d, emp, id, date = today()) => (await pos.stockOf(d, emp, date)).get(String(id))?.left || 0;

test("unsold pieces go back to the hub: they leave the seller and the hub holds them again", async () => {
  const { d, shine } = await setup();
  assert.deepEqual([await held(d, "D1", shine), await pool(d, shine)], [18, 50]);
  const r = await pos.returnMany(d, COACH, { rows: [{ employee_id: "D1", lines: [{ product_id: shine, qty: 18 }] }] }, "H1");
  assert.equal(r.returned, 18);
  assert.deepEqual([await held(d, "D1", shine), await pool(d, shine)], [0, 68]);
  // the next morning the seller starts empty, and the hub can give the pieces out again
  assert.equal(await held(d, "D1", shine, sales.addDays(today(), 1)), 0);
  await pos.give(d, COACH, { employee_id: "D2", lines: [{ product_id: shine, qty: 60 }] }, "H1");
  assert.equal(await pool(d, shine), 8);
});

test("a seller cannot hand back more than they hold, and the whole return is refused if one line is too much", async () => {
  const { d, shine } = await setup();
  await assert.rejects(() => pos.returnMany(d, COACH, { rows: [{ employee_id: "D1", lines: [{ product_id: shine, qty: 19 }] }] }, "H1"), /holds only 18/);
  await assert.rejects(() => pos.returnMany(d, COACH, { rows: [{ employee_id: "D2", lines: [{ product_id: shine, qty: 5 }] }, { employee_id: "D1", lines: [{ product_id: shine, qty: 99 }] }] }, "H1"), /holds only/);
  assert.equal(await held(d, "D2", shine), 20, "nothing was recorded for D2 either");
  await assert.rejects(() => pos.returnMany(d, COACH, { rows: [{ employee_id: "D9", lines: [{ product_id: shine, qty: 1 }] }] }, "H1"), /Outside your hub/);
  await assert.rejects(() => pos.returnMany(d, COACH, { rows: [] }, "H1"), /at least one/);
  await assert.rejects(() => pos.returnMany(d, COACH, { date: sales.addDays(today(), 1), rows: [{ employee_id: "D1", lines: [{ product_id: shine, qty: 1 }] }] }, "H1"), /not happened/);
});

test("a return can be undone while the hub still holds the pieces; the seller sells only what is left after a return", async () => {
  const { d, shine } = await setup();
  await pos.returnMany(d, COACH, { rows: [{ employee_id: "D1", lines: [{ product_id: shine, qty: 10 }] }] }, "H1");
  await assert.rejects(() => pos.sell(d, { username: "seller", employee_id: "D1" }, { product_id: shine, qty: 9 }), /left|only/i);
  const row = await d.get("SELECT id FROM stock_returns LIMIT 1");
  await pos.give(d, COACH, { employee_id: "D2", lines: [{ product_id: shine, qty: 60 }] }, "H1"); // the hub has 60 now
  await assert.rejects(() => pos.removeReturn(d, COACH, row.id, "H1"), /already given/);
  await pos.takeBack(d, COACH, (await d.get("SELECT id FROM stock_issues WHERE employee_id = 'D2' AND qty = 60")).id, "H1");
  await pos.removeReturn(d, COACH, row.id, "H1");
  assert.equal(await held(d, "D1", shine), 18);
  await assert.rejects(() => pos.removeReturn(d, { username: "c2", hub: "H2" }, row.id, "H2"), /not found|Outside/);
});

test("the morning list shows what each seller holds after returns and damage, and what was handed back today", async () => {
  const { d, shine } = await setup();
  await pos.returnMany(d, COACH, { rows: [{ employee_id: "D1", lines: [{ product_id: shine, qty: 8 }] }] }, "H1");
  await damage.record(d, COACH, { kind: "seller", employee_id: "D1", product_id: shine, qty: 2, reason: "Broken" });
  const m = await pos.morning(d, { hub: "H1" });
  const d1 = m.sellers.find((s) => s.employee_id === "D1");
  assert.deepEqual(d1.left.map((l) => [l.product, l.qty]), [["Shine", 8]]);
  assert.deepEqual(d1.returned.map((r) => [r.product, r.qty]), [["Shine", 8]]);
  assert.equal(m.pools.H1[0].left, 58);
});

test("returns follow the product when it is deleted and restored, and show in the usage warning net of what was handed back", async () => {
  const { d, shine } = await setup();
  await pos.returnMany(d, COACH, { rows: [{ employee_id: "D1", lines: [{ product_id: shine, qty: 18 }] }] }, "H1");
  const u = await products.usage(d, shine);
  assert.deepEqual(u.hubs.map((h) => [h.sent, h.given, h.in_hub]), [[100, 32, 68]]);
  await products.remove(d, shine, "admin", { force: true });
  assert.equal((await d.get("SELECT COUNT(*) AS n FROM stock_returns")).n, 0);
  await recovery.restoreProduct(d, ADMIN, (await recovery.deletedProducts(d))[0].id);
  assert.equal((await d.get("SELECT COUNT(*) AS n FROM stock_returns")).n, 1);
  assert.equal(await pool(d, shine), 68);
});

test("the seller stock book keeps every day: held in the morning, given, sold, handed back, damaged, held at night", async () => {
  const { d, shine } = await setup();
  await pos.returnMany(d, COACH, { rows: [{ employee_id: "D1", lines: [{ product_id: shine, qty: 8 }] }] }, "H1");
  await damage.record(d, COACH, { kind: "seller", employee_id: "D1", product_id: shine, qty: 2, reason: "Broken" });
  const exp = require("../export");
  const out = await exp.make(d, "stock-ledger", "xlsx", { can: () => true, period: today().slice(0, 7), hub: "H1", username: "admin" });
  assert.match(out.filename, /^stock-ledger-\d{4}-\d{2}\.xlsx$/);
  const m = await exp.REPORTS["stock-ledger"]({ db: d, period: today().slice(0, 7), hub: "H1" });
  const row = m.rows.find((r) => r[2] === "D1");
  // held in the morning 0, given 30, sold 12, handed back 8, damaged 2, held at night 8
  assert.deepEqual(row.slice(5), [0, 30, 12, 8, 2, 8]);
  const next = await exp.REPORTS["stock-ledger"]({ db: d, period: today().slice(0, 7), hub: "H2" });
  assert.equal(next.rows.length, 0, "the hub filter keeps to one hub");
});
