// Damaged stock, correcting a delivery to a hub, and deleting a product that is already in use (with everything that goes with it).
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const svc = require("../service");
const auth = require("../auth");
const products = require("../products");
const pos = require("../pos");
const sales = require("../sales");
const damage = require("../damage");
const weekstock = require("../weekstock");

const seller = { pay_scheme: "tiered", target: 100000, basic_pay: 25000, commission_rate: 0.3, base_commission_rate: 0.25, food_per_day: 0, food_min_days: 0, security_deduction_rule: "none" };
const ADMIN = { username: "admin" };
const COACH = { username: "coach1", hub: "H1" };
const COACH2 = { username: "coach2", hub: "H2" };
const today = () => sales.today();

async function setup() {
  const d = await db.open(":memory:");
  await auth.setup(d, { username: "admin", full_name: "Admin", password: "admin12345" });
  await svc.createEntry(d, "hubs", { code: "H1", name: "Hub 1" }, "admin");
  await svc.createEntry(d, "hubs", { code: "H2", name: "Hub 2" }, "admin");
  const add = (id, hub) => svc.createEntry(d, "staff", { employee_id: id, name: `Name ${id}`, hub, staff_level: "distributor", bank_account_no: "1111" + id.replace(/\D/g, "").padStart(4, "0"), ...seller }, "admin");
  await add("D1", "H1"); await add("D9", "H2");
  const shine = Number((await products.create(d, { name: "Shine", list_price: 850, cost_price: 300 }, "admin")).id);
  const vim = Number((await products.create(d, { name: "Vim", list_price: 500, cost_price: 190 }, "admin")).id);
  for (const id of [shine, vim]) await products.addStock(d, id, { qty: 1000 }, "admin");
  await pos.giveToHub(d, ADMIN, { hub: "H1", lines: [{ product_id: shine, qty: 200 }, { product_id: vim, qty: 50 }] });
  await pos.give(d, COACH, { employee_id: "D1", date: sales.addDays(today(), -2), lines: [{ product_id: shine, qty: 10 }] }, "H1");
  const issue = await d.get("SELECT id FROM hub_issues WHERE product_id = ? ORDER BY id LIMIT 1", shine);
  return { d, shine, vim, issueId: Number(issue.id) };
}
const office = async (d, id) => (await products.officeStock(d)).get(String(id)).left;
const pool = async (d, hub, id) => (await pos.poolOf(d, hub)).get(String(id)).left;
const held = async (d, emp, id) => (await pos.stockOf(d, emp, today())).get(String(id)).left;

test("a delivery to a hub can be edited: more, fewer, another day, a note; with the limits that keep the stock right", async () => {
  const { d, shine, issueId } = await setup();
  assert.equal(await office(d, shine), 800);
  await pos.editHubIssue(d, ADMIN, issueId, { qty: 250, note: "Corrected: 250 were sent" });
  assert.equal(await office(d, shine), 750);
  assert.equal(await pool(d, "H1", shine), 240, "250 sent less the 10 given to D1");
  assert.equal((await d.get("SELECT note FROM hub_issues WHERE id = ?", issueId)).note, "Corrected: 250 were sent");
  await pos.editHubIssue(d, ADMIN, issueId, { qty: 100, date: sales.addDays(today(), -1) });
  assert.equal(await pool(d, "H1", shine), 90);
  assert.equal((await d.get("SELECT date FROM hub_issues WHERE id = ?", issueId)).date, sales.addDays(today(), -1));
  // the hub gave 10 to a seller, so it cannot be lowered below 10
  await assert.rejects(() => pos.editHubIssue(d, ADMIN, issueId, { qty: 9 }), /lowered to 10 at the least/);
  await pos.editHubIssue(d, ADMIN, issueId, { qty: 10 });
  assert.equal(await pool(d, "H1", shine), 0);
  // the office cannot send more than it holds
  await assert.rejects(() => pos.editHubIssue(d, ADMIN, issueId, { qty: 2000 }), /office has only/);
  await assert.rejects(() => pos.editHubIssue(d, ADMIN, issueId, { qty: 0 }), /whole number/);
  await assert.rejects(() => pos.editHubIssue(d, ADMIN, issueId, { date: sales.addDays(today(), 1) }), /future/);
  await assert.rejects(() => pos.editHubIssue(d, ADMIN, 99999, { qty: 5 }), /not found/);
});

test("damaged pieces leave the office stock; only the admin records them; they can be put back", async () => {
  const { d, shine } = await setup();
  const r = await damage.record(d, ADMIN, { kind: "office", product_id: shine, qty: 20, reason: "Broken", note: "Dropped in the store" });
  assert.equal(await office(d, shine), 780);
  assert.equal(r.product, "Shine");
  await assert.rejects(() => damage.record(d, COACH, { kind: "office", product_id: shine, qty: 1, reason: "Broken" }), /recorded by the admin/);
  await assert.rejects(() => damage.record(d, ADMIN, { kind: "office", product_id: shine, qty: 5000, reason: "Broken" }), /Only 780 Shine are held/);
  await assert.rejects(() => damage.record(d, ADMIN, { kind: "office", product_id: shine, qty: 1 }), /why/);
  await assert.rejects(() => damage.record(d, ADMIN, { kind: "gift", product_id: shine, qty: 1, reason: "Broken" }), /Choose where/);
  // stock that damaged pieces came from cannot be removed under them
  const rec = await d.get("SELECT id FROM product_receipts WHERE product_id = ? LIMIT 1", shine);
  await assert.rejects(() => products.removeStock(d, rec.id, "admin"), /already been sent|cannot|sent/);
  await damage.remove(d, ADMIN, r.id);
  assert.equal(await office(d, shine), 800);
  assert.equal((await products.list(d)).find((p) => p.id === shine).damaged, 0);
});

test("damaged pieces in a hub and with a seller leave that stock; a coacher keeps to their own hub", async () => {
  const { d, shine, vim } = await setup();
  const h = await damage.record(d, COACH, { kind: "hub", product_id: vim, qty: 15, reason: "Expired" });
  assert.equal(await pool(d, "H1", vim), 35);
  await assert.rejects(() => damage.record(d, COACH, { kind: "hub", product_id: vim, qty: 36, reason: "Expired" }), /Only 35 Vim are held/);
  await assert.rejects(() => damage.record(d, ADMIN, { kind: "hub", product_id: vim, qty: 1, reason: "Broken" }), /hub's coacher/);
  const s = await damage.record(d, COACH, { kind: "seller", employee_id: "D1", product_id: shine, qty: 3, reason: "Leaked or water damage", date: today() });
  assert.equal(await held(d, "D1", shine), 7);
  await assert.rejects(() => damage.record(d, COACH, { kind: "seller", employee_id: "D1", product_id: shine, qty: 8, reason: "Broken" }), /Only 7 Shine/);
  await assert.rejects(() => damage.record(d, COACH, { kind: "seller", employee_id: "D9", product_id: shine, qty: 1, reason: "Broken" }), /Outside your hub/);
  await assert.rejects(() => damage.remove(d, COACH2, h.id), /Outside your hub/);
  // the seller's till sees the lower stock, and cannot sell more than is left
  assert.equal((await pos.state(d, { username: "seller", employee_id: "D1" })).products.find((p) => p.id === shine).left, 7);
  await damage.remove(d, COACH, s.id);
  assert.equal(await held(d, "D1", shine), 10);
  assert.deepEqual((await damage.held(d, COACH, { kind: "hub" })).map((p) => [p.name, p.left]), [["Shine", 190], ["Vim", 35]]);
});

test("the weekly stock sheet takes the damaged pieces off what should be there", async () => {
  const { d, shine } = await setup();
  await damage.record(d, COACH, { kind: "hub", product_id: shine, qty: 5, reason: "Broken" });
  await damage.record(d, COACH, { kind: "seller", employee_id: "D1", product_id: shine, qty: 2, reason: "Broken", date: today() });
  const w = await weekstock.week(d, { hub: "H1", date: today() });
  const r = w.products.find((p) => p.id === shine);
  assert.equal(r.damaged, 7);
  assert.equal(r.expected, r.total - r.sold - 7);
  // next week the damaged pieces are gone from the opening stock
  const next = await weekstock.week(d, { hub: "H1", date: sales.addDays(today(), 7) });
  assert.equal(next.products.find((p) => p.id === shine).opening, r.expected);
});

test("the damaged list shows what each cost at the purchase price, by reason, for the coacher's hub or all hubs", async () => {
  const { d, shine, vim } = await setup();
  await damage.record(d, ADMIN, { kind: "office", product_id: shine, qty: 10, reason: "Broken" });
  await damage.record(d, COACH, { kind: "hub", product_id: vim, qty: 4, reason: "Expired" });
  await damage.record(d, COACH, { kind: "seller", employee_id: "D1", product_id: shine, qty: 2, reason: "Broken", date: today() });
  const period = today().slice(0, 7);
  const all = await damage.list(d, ADMIN, { period });
  assert.equal(all.entries.length, 3);
  assert.deepEqual([all.totals.pieces, all.totals.cost], [16, 10 * 30000 + 4 * 19000 + 2 * 30000]);
  assert.deepEqual(all.by_reason.map((r) => [r.reason, r.pieces]), [["Broken", 12], ["Expired", 4]]);
  const mine = await damage.list(d, COACH, { period });
  assert.equal(mine.entries.length, 2, "the coacher sees the hub's records, not the office's");
  assert.equal((await damage.list(d, COACH2, { period })).entries.length, 0);
});

test("a product in use can be deleted with force: its stock, sales detail and damaged records go; the warning says what", async () => {
  const { d, shine } = await setup();
  const me = { username: "seller", employee_id: "D1" };
  await pos.sell(d, me, { product_id: shine, qty: 2 });
  await damage.record(d, COACH, { kind: "hub", product_id: shine, qty: 5, reason: "Broken" });
  const u = await products.usage(d, shine);
  assert.deepEqual([u.used, u.sent_total, u.given_to_sellers, u.sale_lines, u.sold_pieces, u.damaged], [true, 200, 10, 1, 2, 5]);
  assert.deepEqual(u.hubs.map((h) => [h.code, h.sent, h.given, h.in_hub]), [["H1", 200, 10, 185]]);
  assert.equal(u.office_left, 800);
  await assert.rejects(() => products.remove(d, shine, "admin"), /Deleting it removes all of that stock/);
  assert.equal((await d.get("SELECT COUNT(*) AS n FROM products WHERE id = ?", shine)).n, 1, "nothing changed without force");
  const r = await products.remove(d, shine, "admin", { force: true });
  assert.equal(r.deleted, true);
  for (const t of ["products", "hub_issues", "stock_issues", "sale_lines", "stock_damage", "product_receipts"]) {
    assert.equal((await d.get(`SELECT COUNT(*) AS n FROM ${t} WHERE ${t === "products" ? "id" : "product_id"} = ?`, shine)).n, 0, t);
  }
  assert.equal((await d.get("SELECT COUNT(*) AS n FROM daily_log")).n, 1, "the day's sheet total stays");
  assert.equal((await products.list(d)).length, 1, "the other product is untouched");
});

test("an unused product still goes at once, and a product with sales in a closed month cannot be deleted", async () => {
  const { d, shine, vim } = await setup();
  const fresh = Number((await products.create(d, { name: "Fresh", list_price: 100, cost_price: 50 }, "admin")).id);
  assert.equal((await products.usage(d, fresh)).used, false);
  assert.deepEqual((await products.remove(d, fresh, "admin")).deleted, true);
  await pos.sell(d, { username: "seller", employee_id: "D1" }, { product_id: shine, qty: 1 });
  await sales.confirm(d, { username: "coach1" }, { all: true, period: today().slice(0, 7) }, "H1");
  await svc.finalizePeriod(d, today().slice(0, 7), "admin");
  await assert.rejects(() => products.remove(d, shine, "admin", { force: true }), /already closed/);
  assert.ok(await d.get("SELECT 1 AS x FROM products WHERE id = ?", shine), "still there");
  assert.equal((await products.usage(d, vim)).used, true, "vim was sent to a hub");
});

test("an office stock line can be edited, but not below what the office already sent or lost", async () => {
  const { d, shine } = await setup();
  const rec = await d.get("SELECT id FROM product_receipts WHERE product_id = ? LIMIT 1", shine);
  const r = await products.editStock(d, rec.id, { qty: 1500, note: "Corrected" }, "admin");
  assert.equal(r.office_stock, 1300);
  assert.equal((await d.get("SELECT note FROM product_receipts WHERE id = ?", rec.id)).note, "Corrected");
  await assert.rejects(() => products.editStock(d, rec.id, { qty: 199 }, "admin"), /at the least/);
  assert.equal((await products.editStock(d, rec.id, { qty: 200 }, "admin")).office_stock, 0);
  await assert.rejects(() => products.editStock(d, rec.id, { qty: 0 }, "admin"), /whole number/);
  await assert.rejects(() => products.editStock(d, rec.id, { date: "2999-01-01" }, "admin"), /future/);
  await assert.rejects(() => products.editStock(d, 99999, { qty: 5 }, "admin"), /not found/);
});
