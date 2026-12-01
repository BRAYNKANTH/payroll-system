// Records that could only be removed and added again can now be corrected in place: the cash book, stock given to a seller, returns, damaged pieces and salary payments.
const test = require("node:test");
const assert = require("node:assert/strict");
const db = require("../db");
const svc = require("../service");
const auth = require("../auth");
const products = require("../products");
const pos = require("../pos");
const sales = require("../sales");
const damage = require("../damage");
const cashbook = require("../cashbook");
const payments = require("../payments");

const seller = { pay_scheme: "tiered", target: 100000, basic_pay: 25000, commission_rate: 0.3, base_commission_rate: 0.25, food_per_day: 0, food_min_days: 0, security_deduction_rule: "none" };
const ADMIN = { username: "admin" };
const COACH = { username: "coach1", hub: "H1" };
const COACH2 = { username: "coach2", hub: "H2" };
const today = () => sales.today();
const P = () => today().slice(0, 7);

async function setup() {
  const d = await db.open(":memory:");
  await auth.setup(d, { username: "admin", full_name: "Admin", password: "admin12345" });
  await svc.createEntry(d, "hubs", { code: "H1", name: "Hub 1" }, "admin");
  await svc.createEntry(d, "hubs", { code: "H2", name: "Hub 2" }, "admin");
  const add = (id, hub, extra = {}) => svc.createEntry(d, "staff", { employee_id: id, name: `Name ${id}`, hub, staff_level: id.startsWith("M") ? "manager" : "distributor", bank_account_no: "1111" + id.replace(/\D/g, "").padStart(4, "0"), ...seller, ...extra }, "admin");
  await add("M1", "H1"); await add("M2", "H1"); await add("D1", "H1", { upline_id: "M1" }); await add("D2", "H1");
  const shine = Number((await products.create(d, { name: "Shine", list_price: 850, cost_price: 300 }, "admin")).id);
  await products.addStock(d, shine, { qty: 1000 }, "admin");
  await pos.giveToHub(d, ADMIN, { hub: "H1", lines: [{ product_id: shine, qty: 100 }] });
  await pos.give(d, COACH, { employee_id: "D1", lines: [{ product_id: shine, qty: 30 }] }, "H1");
  await pos.sell(d, { username: "seller", employee_id: "D1" }, { product_id: shine, qty: 12 });
  return { d, shine };
}
const pool = async (d, id) => (await pos.poolOf(d, "H1")).get(String(id)).left;
const held = async (d, id) => (await pos.stockOf(d, "D1", today())).get(String(id))?.left || 0;

test("a cash book entry can be corrected: the amount, day, category, note and the manager; the kind stays", async () => {
  const { d } = await setup();
  const e = await cashbook.add(d, COACH, { kind: "expense", category: "Tea", amount: 1500 });
  const r = await cashbook.edit(d, COACH, e.id, { amount: "2,000", note: "Corrected", category: "Transport" });
  assert.deepEqual([r.amount, r.note, r.category, r.kind], [200000, "Corrected", "Transport", "expense"]);
  await assert.rejects(() => cashbook.edit(d, COACH, e.id, { amount: 0 }), /above 0/);
  await assert.rejects(() => cashbook.edit(d, COACH, e.id, { date: sales.addDays(today(), 1) }), /not happened/);
  await assert.rejects(() => cashbook.edit(d, COACH2, e.id, { amount: 5 }), /another hub/);
  await assert.rejects(() => cashbook.edit(d, COACH, 99999, { amount: 5 }), /not found/);
  const draw = await cashbook.add(d, COACH, { kind: "draw", employee_id: "M1", amount: 20000 });
  assert.equal((await cashbook.edit(d, COACH, draw.id, { employee_id: "M2" })).employee_id, "M2", "the cash can be moved to the right manager");
  await assert.rejects(() => cashbook.edit(d, COACH, draw.id, { employee_id: "D1" }), /Choose the manager/);
  // edits are in the audit trail
  assert.ok(await d.get("SELECT 1 AS x FROM audit_log WHERE table_name = 'cash_book_entries' AND action = 'update'"));
});

test("stock given to a seller can be corrected, but not below what they sold, nor above what the hub holds", async () => {
  const { d, shine } = await setup();
  const row = await d.get("SELECT id FROM stock_issues WHERE employee_id = 'D1'");
  assert.deepEqual([await held(d, shine), await pool(d, shine)], [18, 70]);
  await pos.editIssue(d, COACH, row.id, { qty: 50, note: "Gave 50, not 30" }, "H1");
  assert.deepEqual([await held(d, shine), await pool(d, shine)], [38, 50]);
  await assert.rejects(() => pos.editIssue(d, COACH, row.id, { qty: 11 }, "H1"), /lowered to 12 at the least/);
  await assert.rejects(() => pos.editIssue(d, COACH, row.id, { qty: 500 }, "H1"), /only/);
  await pos.editIssue(d, COACH, row.id, { qty: 12 }, "H1");
  assert.equal(await held(d, shine), 0);
  await assert.rejects(() => pos.editIssue(d, { username: "c2", hub: "H2" }, row.id, { qty: 20 }, "H2"), /Outside your hub/);
  await assert.rejects(() => pos.editIssue(d, COACH, row.id, { qty: 0 }, "H1"), /whole number|least 1|Quantity/i);
  await assert.rejects(() => pos.editIssue(d, COACH, 99999, { qty: 5 }, "H1"), /not found/);
});

test("a return can be corrected up to what the seller holds, and down while the hub still has the pieces", async () => {
  const { d, shine } = await setup();
  await pos.returnMany(d, COACH, { rows: [{ employee_id: "D1", lines: [{ product_id: shine, qty: 10 }] }] }, "H1");
  const row = await d.get("SELECT id FROM stock_returns LIMIT 1");
  await pos.editReturn(d, COACH, row.id, { qty: 18, note: "All of it" }, "H1");
  assert.deepEqual([await held(d, shine), await pool(d, shine)], [0, 88]);
  await assert.rejects(() => pos.editReturn(d, COACH, row.id, { qty: 19 }, "H1"), /holds only 0 more/);
  await pos.give(d, { username: "coach1", hub: "H1" }, { employee_id: "D2", lines: [{ product_id: shine, qty: 88 }] }, "H1"); // the hub has given everything out again
  await assert.rejects(() => pos.editReturn(d, COACH, row.id, { qty: 5 }, "H1"), /already given/);
});

test("a damaged record can be corrected: the pieces (within what was held), the reason and the note", async () => {
  const { d, shine } = await setup();
  const r = await damage.record(d, COACH, { kind: "seller", employee_id: "D1", product_id: shine, qty: 3, reason: "Broken" });
  assert.equal(await held(d, shine), 15);
  const e = await damage.edit(d, COACH, r.id, { qty: 18, reason: "Expired", note: "Whole box" });
  assert.deepEqual([e.qty, e.reason, e.note], [18, "Expired", "Whole box"]);
  assert.equal(await held(d, shine), 0);
  await assert.rejects(() => damage.edit(d, COACH, r.id, { qty: 19 }, "H1"), /Only 18 are held/);
  await assert.rejects(() => damage.edit(d, COACH, r.id, { reason: "" }), /why/);
  await assert.rejects(() => damage.edit(d, { username: "c2", hub: "H2" }, r.id, { qty: 1 }), /Outside your hub/);
  const o = await damage.record(d, ADMIN, { kind: "office", product_id: shine, qty: 10, reason: "Broken" });
  await assert.rejects(() => damage.edit(d, COACH, o.id, { qty: 1 }), /admin/);
  assert.equal((await damage.edit(d, ADMIN, o.id, { qty: 20 })).qty, 20);
});

test("a salary payment can be corrected, but the payments cannot add up to more than the salary", async () => {
  const { d } = await setup();
  for (const id of ["D2"]) await svc.createEntry(d, "daily", { date: today(), employee_id: id, business_amount: 80000, settled_amount: 80000 }, "admin");
  await svc.runPeriod(d, P(), "admin");
  const salary = Number((await svc.getPeriodRow(d, P(), "D2")).disbursed_amount);
  const p = await payments.record(d, ADMIN, P(), { employee_id: "D2", amount: salary / 100 / 2, method: "cash" });
  const e = await payments.edit(d, ADMIN, p.id, { amount: salary / 100, method: "cheque", note: "Cheque 12" });
  assert.deepEqual([e.amount, e.method, e.note], [salary, "cheque", "Cheque 12"]);
  assert.equal((await svc.getPeriodRow(d, P(), "D2")).pay_status, "paid");
  await assert.rejects(() => payments.edit(d, ADMIN, p.id, { amount: salary / 100 + 1 }), /can be paid in all/);
  await assert.rejects(() => payments.edit(d, ADMIN, p.id, { method: "gift" }), /cash, cheque/);
  await assert.rejects(() => payments.edit(d, ADMIN, p.id, { paid_on: sales.addDays(today(), 1) }), /future/);
  await assert.rejects(() => payments.edit(d, ADMIN, 99999, { amount: 1 }), /not found/);
});
