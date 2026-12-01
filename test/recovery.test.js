// Getting back from mistakes: put a record back from the audit trail, restore a deleted product, reopen a closed month, and the backups kept in the database.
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
  await svc.createEntry(d, "staff", { employee_id: "D1", name: "Name D1", hub: "H1", staff_level: "distributor", bank_account_no: "11110001", ...seller }, "admin");
  const shine = Number((await products.create(d, { name: "Shine", list_price: 850, cost_price: 300 }, "admin")).id);
  await products.addStock(d, shine, { qty: 1000 }, "admin");
  await pos.giveToHub(d, ADMIN, { hub: "H1", lines: [{ product_id: shine, qty: 200 }] });
  await pos.give(d, COACH, { employee_id: "D1", date: sales.addDays(today(), -2), lines: [{ product_id: shine, qty: 10 }] }, "H1");
  return { d, shine };
}
const lastAudit = (d, table, action) => d.get("SELECT * FROM audit_log WHERE table_name = ? AND action = ? ORDER BY id DESC LIMIT 1", table, action);

test("a deleted record is put back from the audit trail, and a changed one is set back to its old values", async () => {
  const { d, shine } = await setup();
  const r = await damage.record(d, ADMIN, { kind: "office", product_id: shine, qty: 20, reason: "Broken" });
  await damage.remove(d, ADMIN, r.id);
  assert.equal((await d.get("SELECT COUNT(*) AS n FROM stock_damage")).n, 0);
  const del = await lastAudit(d, "stock_damage", "delete");
  const back = await recovery.restore(d, ADMIN, del.id);
  assert.equal(back.restored, true);
  assert.equal((await d.get("SELECT qty FROM stock_damage WHERE id = ?", r.id)).qty, 20);
  await assert.rejects(() => recovery.restore(d, ADMIN, del.id), /already exists/);
  // a changed record goes back to what it was
  const issue = await d.get("SELECT id, qty FROM hub_issues LIMIT 1");
  await pos.editHubIssue(d, ADMIN, issue.id, { qty: 300 });
  const upd = await lastAudit(d, "hub_issues", "update");
  await recovery.restore(d, ADMIN, upd.id);
  assert.equal((await d.get("SELECT qty FROM hub_issues WHERE id = ?", issue.id)).qty, issue.qty);
  // logins, creations and unknown entries cannot be put back
  const login = await d.get("SELECT id FROM audit_log WHERE table_name = 'users' LIMIT 1");
  await assert.rejects(() => recovery.restore(d, ADMIN, login.id), /cannot be put back/);
  const created = await lastAudit(d, "hub_issues", "create");
  await assert.rejects(() => recovery.restore(d, ADMIN, created.id), /deleted or changed/);
  await assert.rejects(() => recovery.restore(d, ADMIN, 999999), /not found/);
});

test("a product deleted with its stock is kept whole and restored with every stock and sales row", async () => {
  const { d, shine } = await setup();
  await pos.sell(d, { username: "seller", employee_id: "D1" }, { product_id: shine, qty: 2 });
  await damage.record(d, COACH, { kind: "hub", product_id: shine, qty: 5, reason: "Broken" });
  const before = { office: (await products.officeStock(d)).get(String(shine)).left, pool: (await pos.poolOf(d, "H1")).get(String(shine)).left };
  await products.remove(d, shine, "admin", { force: true });
  assert.equal((await d.get("SELECT COUNT(*) AS n FROM products")).n, 0);
  const kept = await recovery.deletedProducts(d);
  assert.equal(kept.length, 1);
  assert.equal(kept[0].name, "Shine");
  // an unused product is not kept (nothing to lose)
  const fresh = Number((await products.create(d, { name: "Fresh", list_price: 100, cost_price: 50 }, "admin")).id);
  await products.remove(d, fresh, "admin");
  assert.equal((await recovery.deletedProducts(d)).length, 1);
  // a product with the same name now blocks the restore
  const clash = Number((await products.create(d, { name: "Shine", list_price: 1, cost_price: 1 }, "admin")).id);
  await assert.rejects(() => recovery.restoreProduct(d, ADMIN, kept[0].id), /exists now/);
  await products.remove(d, clash, "admin");
  const r = await recovery.restoreProduct(d, ADMIN, kept[0].id);
  assert.equal(r.restored, true);
  assert.equal((await products.officeStock(d)).get(String(shine)).left, before.office);
  assert.equal((await pos.poolOf(d, "H1")).get(String(shine)).left, before.pool);
  assert.equal((await d.get("SELECT COUNT(*) AS n FROM sale_lines WHERE product_id = ?", shine)).n, 1);
  assert.equal((await d.get("SELECT COUNT(*) AS n FROM stock_damage WHERE product_id = ?", shine)).n, 1);
  await assert.rejects(() => recovery.restoreProduct(d, ADMIN, kept[0].id), /already been restored/);
});

test("a closed month can be reopened by the admin with a reason, latest month first, and is backed up before", async () => {
  const { d, shine } = await setup();
  const P = today().slice(0, 7);
  await pos.sell(d, { username: "seller", employee_id: "D1" }, { product_id: shine, qty: 1 });
  await sales.confirm(d, COACH, { all: true, period: P }, "H1");
  await svc.finalizePeriod(d, P, "admin");
  assert.equal(await svc.isFinalized(d, P), true);
  assert.ok((await recovery.listBackups(d)).some((b) => b.reason === `Before closing ${P}`), "a backup is made before closing");
  await assert.rejects(() => damage.record(d, COACH, { kind: "hub", product_id: shine, qty: 1, reason: "Broken" }), /closed/);
  await assert.rejects(() => svc.reopenPeriod(d, P, "admin", ""), /why/);
  await assert.rejects(() => svc.reopenPeriod(d, "2020-01", "admin", "Wrong figure"), /not closed/);
  await svc.reopenPeriod(d, P, "admin", "A wrong sale was entered");
  assert.equal(await svc.isFinalized(d, P), false);
  const log = await lastAudit(d, "periods", "reopen");
  assert.match(log.new_value, /A wrong sale was entered/);
  assert.ok((await recovery.listBackups(d)).some((b) => b.reason === `Before reopening ${P}`));
  await damage.record(d, COACH, { kind: "hub", product_id: shine, qty: 1, reason: "Broken" }); // the month accepts changes again
});

test("backups are kept in the database: made on request, the latest ten kept, downloadable, one a day", async () => {
  const { d } = await setup();
  const b = await recovery.autoBackup(d, "Backup made on request", "admin");
  const file = await recovery.getBackup(d, b.id);
  const json = JSON.parse(file.download);
  assert.ok(json.tables.products.length === 1 && json.tables.hub_issues.length === 1, "stock and hub deliveries are in the copy");
  assert.equal(json.tables.audit_log, undefined, "the audit trail is only in the file the admin downloads");
  assert.ok(json.tables.users.every((u) => u.password_hash === undefined), "passwords are not in it");
  for (let i = 0; i < 12; i++) await recovery.autoBackup(d, "More " + i, "system");
  assert.equal((await recovery.listBackups(d)).length, 10);
  assert.equal(await recovery.dailyBackup(d), null, "one was made a moment ago, so no new daily one");
  await assert.rejects(() => recovery.getBackup(d, 99999), /not found/);
});

test("the audit trail can show changes only, leaving out views and sign-ins", async () => {
  const { d } = await setup();
  await db.logEvent(d, { user: "admin", table: "view", key: "payroll 2026-11", action: "view" });
  const everything = await svc.auditSearch(d, {});
  const changes = await svc.auditSearch(d, { table: "changes" });
  assert.ok(everything.some((r) => r.table_name === "view"));
  assert.ok(changes.length > 0 && !changes.some((r) => r.table_name === "view"));
});
