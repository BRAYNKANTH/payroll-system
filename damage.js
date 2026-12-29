// Damaged stock: pieces that are broken, expired or leaked are taken out of a stock, with the reason, and valued at the purchase price.
//   office   what the office holds (the admin records it)
//   hub      what a hub holds and has not given out (the hub's coacher records it)
//   seller   what a seller holds (the hub's coacher records it)
// The pieces leave that stock at once, so the office stock, the hub stock, the seller's stock and the weekly stock sheet all follow.
// Removing a record puts the pieces back. A month that is closed cannot change.
const { withUser, httpError } = require("./db");
const sales = require("./sales");
const svc = require("./service");
const pos = require("./pos");
const products = require("./products");

const REASONS = ["Broken", "Expired", "Leaked or water damage", "Returned damaged", "Faulty", "Other"];
const MAX_QTY = 100000;
const num = (v) => Number(v) || 0;
const kk = (id) => String(id);

// How many pieces can still be marked damaged from this stock on a day.
async function available(db, { kind, hub, employee_id, product_id, date }) {
  if (kind === "office") return Math.max(0, (await products.officeStock(db)).get(kk(product_id))?.left || 0);
  if (kind === "hub") return Math.max(0, (await pos.poolOf(db, hub)).get(kk(product_id))?.left || 0);
  return Math.max(0, (await pos.stockOf(db, employee_id, date)).get(kk(product_id))?.left || 0);
}

function allowed(user, kind) {
  if (kind === "office") { if (user.hub) throw httpError(403, "Damaged stock in the office is recorded by the admin"); return; }
  if (!user.hub && user.role !== "admin") throw httpError(403, "Damaged stock in a hub or with a seller is recorded by the hub's coacher");
}

async function record(db, user, body) {
  const kind = String(body.kind || "");
  if (!["office", "hub", "seller"].includes(kind)) throw httpError(400, "Choose where the damaged pieces were: the office, a hub or a seller");
  allowed(user, kind);
  const product = await db.get("SELECT id, name FROM products WHERE id = ?", Number(body.product_id));
  if (!product) throw httpError(400, "Choose a product from the list");
  const n = Number(body.qty);
  if (!Number.isInteger(n) || n < 1 || n > MAX_QTY) throw httpError(400, `Enter how many pieces are damaged, a whole number from 1 to ${MAX_QTY.toLocaleString("en-GB")}`);
  const date = String(body.date || sales.today());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) throw httpError(400, "The date must look like 2026-11-18");
  if (date > sales.today()) throw httpError(400, "You cannot date damage in the future");
  const reason = REASONS.includes(body.reason) ? body.reason : String(body.reason || "").trim().slice(0, 60);
  if (!reason) throw httpError(400, "Say why they are damaged");
  const note = String(body.note || "").trim().slice(0, 200) || null;
  let hub = null, employee = null;
  if (kind === "hub") {
    hub = user.hub || String(body.hub || ""); // the admin names the hub
    if (!hub) throw httpError(400, "Choose the hub");
    if (body.hub && String(body.hub) !== hub) throw httpError(403, "Outside your hub");
  } else if (kind === "seller") {
    const s = await db.get("SELECT employee_id, name, hub FROM staff WHERE employee_id = ?", String(body.employee_id || ""));
    if (!s) throw httpError(400, "Choose the seller whose stock it was");
    if (user.hub && s.hub !== user.hub) throw httpError(403, "Outside your hub");
    employee = s.employee_id; hub = s.hub;
  }
  return withUser(db, user.username, async (t) => {
    if (await svc.isFinalized(t, date.slice(0, 7))) throw httpError(409, "That month is closed");
    const have = await available(t, { kind, hub, employee_id: employee, product_id: product.id, date });
    if (n > have) throw httpError(409, have ? `Only ${have} ${product.name} ${have === 1 ? "is" : "are"} held there, so ${n} cannot be damaged` : `No ${product.name} is held there`);
    const row = await t.get(`INSERT INTO stock_damage (date, kind, hub, employee_id, product_id, qty, reason, note, created_by) VALUES (?,?,?,?,?,?,?,?,?) RETURNING *`,
      date, kind, hub, employee, product.id, n, reason, note, user.username);
    return { ...row, id: Number(row.id), product: product.name };
  }, { lockKey: kind === "office" ? "office-stock" : "hub:" + hub });
}

// Change a record: the pieces, the reason, the day or the note. The pieces cannot be more than were held there.
async function edit(db, user, id, body) {
  const row = await db.get("SELECT * FROM stock_damage WHERE id = ?", Number(id));
  if (!row) throw httpError(404, "That record was not found");
  allowed(user, row.kind);
  if (user.hub && row.hub !== user.hub) throw httpError(403, "Outside your hub");
  const n = body.qty === undefined ? row.qty : Number(body.qty);
  if (!Number.isInteger(n) || n < 1 || n > MAX_QTY) throw httpError(400, `Enter how many pieces are damaged, a whole number from 1 to ${MAX_QTY.toLocaleString("en-GB")}`);
  const date = body.date ? String(body.date) : row.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) throw httpError(400, "The date must look like 2026-11-18");
  if (date > sales.today()) throw httpError(400, "You cannot date damage in the future");
  const reason = body.reason === undefined ? row.reason : REASONS.includes(body.reason) ? body.reason : String(body.reason || "").trim().slice(0, 60);
  if (!reason) throw httpError(400, "Say why they are damaged");
  const note = body.note === undefined ? row.note : String(body.note || "").trim().slice(0, 200) || null;
  return withUser(db, user.username, async (t) => {
    for (const d of new Set([row.date, date])) if (await svc.isFinalized(t, d.slice(0, 7))) throw httpError(409, "That month is closed");
    const have = (await available(t, { kind: row.kind, hub: row.hub, employee_id: row.employee_id, product_id: row.product_id, date })) + row.qty; // this record's own pieces are free again
    if (n > have) throw httpError(409, `Only ${have} are held there, so ${n} cannot be damaged`);
    const r = await t.get("UPDATE stock_damage SET qty = ?, reason = ?, date = ?, note = ? WHERE id = ? RETURNING *", n, reason, date, note, row.id);
    return { ...r, id: Number(r.id) };
  }, { lockKey: row.kind === "office" ? "office-stock" : "hub:" + row.hub });
}

async function remove(db, user, id) {
  const row = await db.get("SELECT * FROM stock_damage WHERE id = ?", Number(id));
  if (!row) throw httpError(404, "That record was not found");
  allowed(user, row.kind);
  if (user.hub && row.hub !== user.hub) throw httpError(403, "Outside your hub");
  await withUser(db, user.username, async (t) => {
    if (await svc.isFinalized(t, row.date.slice(0, 7))) throw httpError(409, "That month is closed");
    await t.run("DELETE FROM stock_damage WHERE id = ?", row.id);
  });
  return { deleted: true };
}

// The records of a month (newest first), with what each cost: pieces x the product's purchase price. A coacher sees their own hub; the admin all hubs or one.
async function list(db, user, { period, hub } = {}) {
  const per = period || sales.today().slice(0, 7);
  svc.assertPeriod(per);
  const scope = user.hub || hub || "";
  const rows = await db.all(`SELECT d.*, p.name AS product, p.cost_price, s.name AS seller_name, h.name AS hub_name FROM stock_damage d
    JOIN products p ON p.id = d.product_id LEFT JOIN staff s ON s.employee_id = d.employee_id LEFT JOIN hubs h ON h.code = d.hub
    WHERE left(d.date, 7) = ?${scope ? " AND d.hub = ?" : ""} ORDER BY d.date DESC, d.id DESC`, per, ...(scope ? [scope] : []));
  const entries = rows.map((r) => ({ id: Number(r.id), date: r.date, kind: r.kind, hub: r.hub, hub_name: r.hub_name, employee_id: r.employee_id, seller_name: r.seller_name,
    product_id: Number(r.product_id), product: r.product, qty: r.qty, reason: r.reason, note: r.note, by: r.created_by, cost: r.qty * num(r.cost_price) }));
  const byReason = {};
  for (const e of entries) { const x = byReason[e.reason] || (byReason[e.reason] = { reason: e.reason, pieces: 0, cost: 0 }); x.pieces += e.qty; x.cost += e.cost; }
  return { period: per, hub: scope || null, entries, reasons: REASONS, totals: { pieces: entries.reduce((t, e) => t + e.qty, 0), cost: entries.reduce((t, e) => t + e.cost, 0) }, by_reason: Object.values(byReason).sort((a, b) => b.cost - a.cost) };
}

// What can be marked damaged right now, for the form: the products held in that stock, and how many pieces.
async function held(db, user, { kind, employee_id, date, hub: asked }) {
  if (!["office", "hub", "seller"].includes(kind)) throw httpError(400, "Choose where the damaged pieces are");
  allowed(user, kind);
  const day = String(date || sales.today());
  let hub = null;
  if (kind === "hub") { hub = user.hub || asked; if (!hub) throw httpError(400, "Choose the hub"); }
  if (kind === "seller") {
    const s = await db.get("SELECT employee_id, hub FROM staff WHERE employee_id = ?", String(employee_id || ""));
    if (!s || (user.hub && s.hub !== user.hub)) throw httpError(400, "Choose a seller of your hub");
    hub = s.hub;
  }
  const list = await db.all("SELECT id, name, cost_price FROM products ORDER BY lower(name)");
  const out = [];
  for (const p of list) {
    const left = await available(db, { kind, hub, employee_id, product_id: p.id, date: day });
    if (left > 0) out.push({ id: Number(p.id), name: p.name, left, cost: num(p.cost_price) });
  }
  return out;
}

module.exports = { record, edit, remove, list, held, available, REASONS };
