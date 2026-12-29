// Products: what the company sells, what it pays to buy each one, and the profit that is left after the workers' share.
//
// Of every sale the company pays workers at most 45%: 25% to the seller and 20% to his manager (settings product_seller_share and
// product_manager_share). What remains is the company's, and the product's cost price comes out of that:
//   profit per unit = list price − workers' share − cost price.
// The cost price is the purchase price: change it when the company buys at a new price. Every change is in the audit trail.
const { withUser, getSettings, httpError } = require("./db");

const NOW = "now_iso()";
const STATUSES = ["active", "inactive"];

function rupees(name, raw, { min = 0 } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === "") throw httpError(400, `${name} is required`);
  const n = Number(String(raw).replace(/,/g, ""));
  if (!Number.isFinite(n) || n < min) throw httpError(400, `${name} must be a number${min > 0 ? " above 0" : ""}`);
  return Math.round(n * 100);
}

// Money split of one unit sold at `price`, with the product's `cost`, all in cents.
function economics(price, cost, settings) {
  const seller = Math.round(price * Number(settings.product_seller_share));
  const manager = Math.round(price * Number(settings.product_manager_share));
  const workers = seller + manager;
  const company = price - workers;
  const profit = company - cost;
  return { seller_share: seller, manager_share: manager, workers_share: workers, company_share: company, profit, margin: price ? profit / price : 0 };
}

// What the office holds of each product: everything received minus everything sent to hubs. `db` can be a transaction.
async function officeStock(db) {
  const rows = await db.all(`SELECT p.id,
    COALESCE((SELECT SUM(qty) FROM product_receipts r WHERE r.product_id = p.id), 0)::bigint AS received,
    COALESCE((SELECT SUM(qty) FROM hub_issues h WHERE h.product_id = p.id), 0)::bigint AS sent,
    COALESCE((SELECT SUM(qty) FROM stock_damage d WHERE d.product_id = p.id AND d.kind = 'office'), 0)::bigint AS damaged FROM products p`);
  return new Map(rows.map((r) => [String(r.id), { received: Number(r.received), sent: Number(r.sent), damaged: Number(r.damaged), left: Number(r.received) - Number(r.sent) - Number(r.damaged) }]));
}

async function list(db) {
  const settings = await getSettings(db);
  const rows = await db.all("SELECT p.*, EXISTS (SELECT 1 FROM product_images i WHERE i.product_id = p.id) AS has_image FROM products p ORDER BY (p.status = 'active') DESC, lower(p.name)");
  const office = await officeStock(db);
  return rows.map((p) => { const o = office.get(String(p.id)) || { received: 0, sent: 0, left: 0 }; return { ...p, ...economics(p.list_price, p.cost_price, settings), office_stock: o.left, received: o.received, sent: o.sent, damaged: o.damaged || 0 }; });
}

const slToday = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);

// The office receives stock of a product (the date is today unless another day, not in the future, is given).
async function addStock(db, id, body, user) {
  const p = await db.get("SELECT id, name FROM products WHERE id = ?", Number(id));
  if (!p) throw httpError(404, "Product not found");
  const qty = Number(String(body.qty ?? "").replace(/,/g, ""));
  if (!Number.isInteger(qty) || qty < 1 || qty > 1000000) throw httpError(400, "Enter how many pieces were added, as a whole number");
  const today = slToday();
  const date = body.date ? String(body.date) : today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) throw httpError(400, "The date must look like 2026-11-18");
  if (date > today) throw httpError(400, "You cannot add stock for a day that has not happened yet");
  const note = String(body.note || "").trim().slice(0, 200) || null;
  await withUser(db, user, (t) => t.run("INSERT INTO product_receipts (date, product_id, qty, note, created_by) VALUES (?,?,?,?,?)", date, p.id, qty, note, user));
  const o = (await officeStock(db)).get(String(p.id));
  return { product: p.name, added: qty, date, office_stock: o.left };
}

// A product's office stock and its latest additions.
async function stockHistory(db, id) {
  const p = await db.get("SELECT id, name FROM products WHERE id = ?", Number(id));
  if (!p) throw httpError(404, "Product not found");
  const o = (await officeStock(db)).get(String(p.id));
  const rows = await db.all("SELECT id, date, qty, note, created_by FROM product_receipts WHERE product_id = ? ORDER BY date DESC, id DESC LIMIT 15", p.id);
  return { product: p.name, ...o, receipts: rows.map((r) => ({ id: Number(r.id), date: r.date, qty: r.qty, note: r.note, by: r.created_by })) };
}

// Take back a line added by mistake. Refused when part of it has already been sent to hubs.
async function removeStock(db, rid, user) {
  const r = await db.get("SELECT id, product_id, qty FROM product_receipts WHERE id = ?", Number(rid));
  if (!r) throw httpError(404, "That stock line was not found");
  await withUser(db, user, async (t) => {
    const left = (await officeStock(t)).get(String(r.product_id))?.left || 0;
    if (left < r.qty) throw httpError(409, "Part of this stock has already been sent to hubs, so it cannot be removed");
    await t.run("DELETE FROM product_receipts WHERE id = ?", r.id);
  }, { lockKey: "office-stock" });
  return { deleted: true };
}

// Correct a stock line: the pieces, the day or the note. The office cannot be left with fewer pieces than it already sent to hubs or marked damaged.
async function editStock(db, rid, body, user) {
  const r = await db.get("SELECT id, product_id, qty, date, note FROM product_receipts WHERE id = ?", Number(rid));
  if (!r) throw httpError(404, "That stock line was not found");
  const qty = body.qty === undefined ? r.qty : Number(String(body.qty).replace(/,/g, ""));
  if (!Number.isInteger(qty) || qty < 1 || qty > 1000000) throw httpError(400, "Enter how many pieces were added, as a whole number");
  const date = body.date ? String(body.date) : r.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) throw httpError(400, "The date must look like 2026-11-18");
  if (date > slToday()) throw httpError(400, "You cannot date stock in the future");
  const note = body.note === undefined ? r.note : String(body.note || "").trim().slice(0, 200) || null;
  try {
    await withUser(db, user, async (t) => {
      const left = (await officeStock(t)).get(String(r.product_id))?.left || 0;
      if (left - r.qty + qty < 0) throw httpError(409, `The office has already sent or lost some of this stock, so it cannot be lowered to ${qty}. It can go down to ${Math.max(1, r.qty - left)} at the least`);
      await t.run("UPDATE product_receipts SET qty = ?, date = ?, note = ? WHERE id = ?", qty, date, note, r.id);
    }, { lockKey: "office-stock" });
  } catch (e) {
    if (/finalized|locked|closed/i.test(String(e.message)) && !e.status) throw httpError(409, "That stock line is in a month that is already closed, so it cannot be changed");
    throw e;
  }
  const o = (await officeStock(db)).get(String(r.product_id));
  return { id: r.id, qty, date, note, office_stock: o.left };
}

// Set what the office actually holds (a counted number). `preview` only says what would change. A higher number adds a correction line;
// a lower one reduces the added lines, newest first. What was sent to hubs or marked damaged is never touched.
async function setStock(db, id, body, user) {
  const p = await db.get("SELECT id, name FROM products WHERE id = ?", Number(id));
  if (!p) throw httpError(404, "Product not found");
  const raw = String(body.count ?? "").replace(/,/g, "").trim();
  const count = Number(raw);
  if (!raw || !Number.isInteger(count) || count < 0 || count > 1000000) throw httpError(400, "Enter the number of pieces in the office, as a whole number (0 or more)");
  const plan = async (t) => {
    const o = (await officeStock(t)).get(String(p.id));
    if (body.expect !== undefined && Number(body.expect) !== o.left) throw httpError(409, `The office stock is now ${o.left}. Check the change again`);
    const diff = count - o.left, changes = [];
    if (diff > 0) changes.push({ action: "add", date: slToday(), qty: diff });
    if (diff < 0) {
      const closed = new Set((await t.all("SELECT period FROM periods WHERE status = 'finalized'")).map((r) => r.period));
      let need = -diff;
      for (const r of await t.all("SELECT id, date, qty FROM product_receipts WHERE product_id = ? ORDER BY date DESC, id DESC", p.id)) {
        if (!need) break;
        if (closed.has(r.date.slice(0, 7))) continue;
        const take = Math.min(need, r.qty);
        need -= take;
        changes.push(take === r.qty ? { action: "delete", id: Number(r.id), date: r.date, from: r.qty } : { action: "change", id: Number(r.id), date: r.date, from: r.qty, qty: r.qty - take });
      }
      if (need) throw httpError(409, `Some of this stock was added in a month that is already closed, so the office can go down to ${count + need} at the least`);
    }
    return { product: p.name, from: o.left, to: count, gone_out: o.sent + o.damaged, changes };
  };
  if (body.preview) return plan(db);
  return withUser(db, user, async (t) => {
    const done = await plan(t);
    for (const c of done.changes) {
      if (c.action === "add") await t.run("INSERT INTO product_receipts (date, product_id, qty, note, created_by) VALUES (?,?,?,?,?)", c.date, p.id, c.qty, "Stock count correction", user);
      else if (c.action === "delete") await t.run("DELETE FROM product_receipts WHERE id = ?", c.id);
      else await t.run("UPDATE product_receipts SET qty = ? WHERE id = ?", c.qty, c.id);
    }
    return done;
  }, { lockKey: "office-stock" });
}

// Remove an office stock line altogether, even when its pieces have moved on. What is missing from the office is taken back from the hubs
// (newest delivery first), and where a hub no longer has it, from what its sellers still hold. Pieces sold or damaged, and anything in a closed
// month, cannot come back: the line then stays at that number. `preview` only says what would happen; `expect` is the preview's `check`.
async function removeLine(db, rid, body, user) {
  const pos = require("./pos");
  const found = await db.get("SELECT id, product_id FROM product_receipts WHERE id = ?", Number(rid));
  if (!found) throw httpError(404, "That stock line was not found");
  const plan = async (t) => {
    const line = await t.get("SELECT id, date, qty FROM product_receipts WHERE id = ?", found.id);
    if (!line) throw httpError(404, "That stock line was not found");
    const closed = new Set((await t.all("SELECT period FROM periods WHERE status = 'finalized'")).map((r) => r.period));
    const isClosed = (d) => closed.has(d.slice(0, 7));
    if (isClosed(line.date)) throw httpError(409, "That stock line is in a month that is already closed, so it cannot be removed");
    const pid = found.product_id, key = String(pid);
    const product = (await t.get("SELECT name FROM products WHERE id = ?", pid)).name;
    const office = Math.max(0, (await officeStock(t)).get(key)?.left || 0);
    let need = Math.max(0, line.qty - office);
    const fromHubs = [], fromSellers = [], pools = new Map(), gave = new Map(), held = new Map();
    const deliveries = await t.all("SELECT h.id, h.date, h.hub, h.qty, x.name FROM hub_issues h JOIN hubs x ON x.code = h.hub WHERE h.product_id = ? ORDER BY h.date DESC, h.id DESC", pid);
    for (const h of deliveries) {
      if (!need) break;
      if (isClosed(h.date)) continue;
      const want = Math.min(need, h.qty);
      if (!pools.has(h.hub)) pools.set(h.hub, Math.max(0, (await pos.poolOf(t, h.hub)).get(key)?.left || 0));
      let free = pools.get(h.hub);
      if (free < want) {
        if (!gave.has(h.hub)) gave.set(h.hub, (await t.all(`SELECT i.id, i.date, i.qty, i.employee_id, s.name FROM stock_issues i JOIN staff s ON s.employee_id = i.employee_id
          WHERE s.hub = ? AND i.product_id = ? ORDER BY i.date DESC, i.id DESC`, h.hub, pid)).map((r) => ({ ...r, rest: r.qty })));
        for (const g of gave.get(h.hub)) {
          if (free >= want) break;
          if (isClosed(g.date)) continue;
          if (!held.has(g.employee_id)) held.set(g.employee_id, Math.max(0, (await pos.stockOf(t, g.employee_id, slToday())).get(key)?.left || 0));
          const k = Math.min(want - free, g.rest, held.get(g.employee_id));
          if (!k) continue;
          g.rest -= k; free += k; held.set(g.employee_id, held.get(g.employee_id) - k);
          fromSellers.push({ id: Number(g.id), seller: g.name, hub: h.name, date: g.date, from: g.qty, take: k, rest: g.rest });
        }
      }
      const take = Math.min(want, free);
      pools.set(h.hub, free - take);
      if (!take) continue;
      need -= take;
      fromHubs.push({ id: Number(h.id), hub: h.name, date: h.date, from: h.qty, take, rest: h.qty - take });
    }
    const stays = need, back = fromHubs.reduce((n, x) => n + x.take, 0);
    return { id: Number(line.id), product, date: line.date, qty: line.qty, office, stays, from_hubs: fromHubs, from_sellers: fromSellers,
      check: [line.qty, stays, back, fromSellers.reduce((n, x) => n + x.take, 0)].join(":") };
  };
  if (body.preview) return plan(db);
  return withUser(db, user, async (t) => {
    const done = await plan(t);
    if (body.expect !== done.check) throw httpError(409, "The stock has changed since you looked. Press Delete again to see what will happen now");
    if (done.stays >= done.qty) throw httpError(409, `All ${done.qty} pieces of this line are already sold, damaged or in a closed month, so it cannot be removed`);
    const set = async (table, x) => (x.rest ? t.run(`UPDATE ${table} SET qty = ? WHERE id = ?`, x.rest, x.id) : t.run(`DELETE FROM ${table} WHERE id = ?`, x.id));
    // the same delivery to a seller can be listed once only, so `rest` is what is left of it
    for (const x of done.from_sellers) await set("stock_issues", x);
    for (const x of done.from_hubs) await set("hub_issues", x);
    if (done.stays) await t.run("UPDATE product_receipts SET qty = ? WHERE id = ?", done.stays, done.id);
    else await t.run("DELETE FROM product_receipts WHERE id = ?", done.id);
    return done;
  }, { lockKey: "office-stock" });
}

// Active product names and selling prices for the stock sheets. Anyone who enters data may see these; the purchase price and profit stay admin-only.
async function names(db) {
  return db.all("SELECT name, list_price FROM products WHERE status = 'active' ORDER BY lower(name)");
}

function cleanName(raw) {
  const name = String(raw ?? "").trim();
  if (!name || name.length > 80) throw httpError(400, "Name is required (up to 80 characters)");
  return name;
}

const dupe = (err) => (err.code === "23505" ? httpError(409, "A product with that name already exists") : err);

async function create(db, body, user) {
  const row = { name: cleanName(body.name), list_price: rupees("Selling price", body.list_price, { min: 0.01 }), cost_price: rupees("Purchase price", body.cost_price),
    status: STATUSES.includes(body.status) ? body.status : "active" };
  try {
    return await withUser(db, user, (t) => t.get(`INSERT INTO products (name, list_price, cost_price, status, created_by) VALUES (?,?,?,?,?) RETURNING *`,
      row.name, row.list_price, row.cost_price, row.status, user));
  } catch (err) { throw dupe(err); }
}

async function update(db, id, body, user) {
  const existing = await db.get("SELECT * FROM products WHERE id = ?", Number(id));
  if (!existing) throw httpError(404, "Product not found");
  const set = {};
  if (body.name !== undefined) set.name = cleanName(body.name);
  if (body.list_price !== undefined) set.list_price = rupees("Selling price", body.list_price, { min: 0.01 });
  if (body.cost_price !== undefined) set.cost_price = rupees("Purchase price", body.cost_price);
  if (body.status !== undefined) { if (!STATUSES.includes(body.status)) throw httpError(400, "Invalid status"); set.status = body.status; }
  // What the public shop shows: a short description, and whether the product is listed there at all.
  if (body.description !== undefined) { const d = String(body.description ?? "").trim(); if (d.length > 400) throw httpError(400, "The shop description can be up to 400 characters"); set.description = d || null; }
  if (body.in_shop !== undefined) set.in_shop = body.in_shop === true || body.in_shop === "true" || body.in_shop === "1" || body.in_shop === 1;
  const cols = Object.keys(set).filter((c) => set[c] !== existing[c]);
  if (!cols.length) return existing;
  try {
    return await withUser(db, user, (t) => t.get(`UPDATE products SET ${cols.map((c) => `${c} = ?`).join(", ")}, updated_by = ?, updated_at = ${NOW} WHERE id = ? RETURNING *`,
      ...cols.map((c) => set[c]), user, existing.id));
  } catch (err) { throw dupe(err); }
}

// What deleting a product would remove, so the warning can say it plainly: the stock in the office, in every hub and with the sellers, and the sales
// and damaged records that carry the product.
async function usage(db, id) {
  const p = await db.get("SELECT id, name FROM products WHERE id = ?", Number(id));
  if (!p) throw httpError(404, "Product not found");
  const n = async (sql, ...a) => Number((await db.get(sql, ...a)).n) || 0;
  const office = (await officeStock(db)).get(String(p.id)) || { received: 0, sent: 0, damaged: 0, left: 0 };
  const sent = await db.all(`SELECT h.code, h.name, SUM(i.qty) AS sent FROM hub_issues i JOIN hubs h ON h.code = i.hub WHERE i.product_id = ? GROUP BY h.code, h.name ORDER BY h.code`, p.id);
  const given = await db.all(`SELECT s.hub, SUM(i.qty) AS n FROM stock_issues i JOIN staff s ON s.employee_id = i.employee_id WHERE i.product_id = ? GROUP BY s.hub`, p.id);
  const soldBy = await db.all(`SELECT s.hub, SUM(l.qty) AS n FROM sale_lines l JOIN staff s ON s.employee_id = l.employee_id WHERE l.product_id = ? GROUP BY s.hub`, p.id);
  const dmg = await db.all(`SELECT kind, hub, SUM(qty) AS n FROM stock_damage WHERE product_id = ? GROUP BY kind, hub`, p.id);
  const handed = await db.all(`SELECT s.hub, SUM(r.qty) AS n FROM stock_returns r JOIN staff s ON s.employee_id = r.employee_id WHERE r.product_id = ? GROUP BY s.hub`, p.id);
  const givenBy = new Map(given.map((r) => [r.hub, Number(r.n)])), soldIn = new Map(soldBy.map((r) => [r.hub, Number(r.n)]));
  for (const r of handed) givenBy.set(r.hub, (givenBy.get(r.hub) || 0) - Number(r.n)); // handed back to the hub: no longer with the sellers
  const hubDamaged = new Map(dmg.filter((r) => r.kind === "hub").map((r) => [r.hub, Number(r.n)]));
  const hubs = sent.map((h) => ({ code: h.code, name: h.name, sent: Number(h.sent), given: givenBy.get(h.code) || 0, sold: soldIn.get(h.code) || 0,
    in_hub: Number(h.sent) - (givenBy.get(h.code) || 0) - (hubDamaged.get(h.code) || 0) }));
  const out = {
    product: p.name, office_left: Math.max(0, office.left), received: office.received,
    hubs, sent_total: hubs.reduce((t, h) => t + h.sent, 0), hub_left: hubs.reduce((t, h) => t + Math.max(0, h.in_hub), 0),
    given_to_sellers: given.reduce((t, r) => t + Number(r.n), 0), sale_lines: await n("SELECT COUNT(*) AS n FROM sale_lines WHERE product_id = ?", p.id),
    sold_pieces: soldBy.reduce((t, r) => t + Number(r.n), 0), damaged: dmg.reduce((t, r) => t + Number(r.n), 0), week_counts: await n("SELECT COUNT(*) AS n FROM hub_week_counts WHERE product_id = ?", p.id),
  };
  out.used = out.sent_total > 0 || out.given_to_sellers > 0 || out.sale_lines > 0 || out.damaged > 0 || out.week_counts > 0;
  return out;
}

// Delete a product. One that was never used goes at once (with the stock the office received). One that was already sent to a hub, given to a seller,
// sold or marked damaged is deleted only with force: everything that carries it goes too (stock in the hubs and with the sellers, the product detail of
// past sales, damaged records), because those figures cannot stand without the product. The daily sheet totals stay. A closed month cannot lose its history.
async function remove(db, id, user, { force = false } = {}) {
  const p = await db.get("SELECT id, name FROM products WHERE id = ?", Number(id));
  if (!p) throw httpError(404, "Product not found");
  const u = await usage(db, p.id);
  if (u.used && !force) throw httpError(409, `${p.name} has already been sent to a hub, given to a seller, sold or marked damaged. Deleting it removes all of that stock and its sales detail. Confirm to delete it anyway, or set it to Inactive instead.`);
  if (u.used) await require("./recovery").autoBackup(db, `Before deleting ${p.name} with its stock`, user);
  try {
    await withUser(db, user, async (t) => {
      if (u.used) await require("./recovery").keepProduct(t, p, user); // kept whole, so it can be restored
      for (const table of ["hub_week_counts", "stock_damage", "sale_lines", "stock_returns", "stock_issues", "hub_issues", "product_receipts"]) await t.run(`DELETE FROM ${table} WHERE product_id = ?`, p.id);
      await t.run("DELETE FROM products WHERE id = ?", p.id);
    }, { lockKey: "office-stock" });
  } catch (err) {
    if (/finalized|locked/i.test(String(err.message))) throw httpError(409, `${p.name} has stock or sales in a month that is already closed, so it cannot be deleted. Set it to Inactive instead.`);
    throw err;
  }
  return { deleted: true, removed: u, restorable: !!u.used };
}

// The company's profit for a month, from what was sold (the stock counts: sold × unit price) and the catalogue's cost prices.
// A stock line is matched to a product by name; lines with no matching product are listed with no cost, so the gap is visible.
async function profitReport(db, period) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period || "")) throw httpError(400, `Invalid period "${period}" (expected YYYY-MM)`);
  const settings = await getSettings(db);
  const share = Number(settings.product_seller_share) + Number(settings.product_manager_share);
  const sold = await db.all(`SELECT product, SUM(sold)::bigint AS qty, SUM(sold * unit_price)::bigint AS revenue FROM stock_recon
    WHERE period = ? AND sold > 0 GROUP BY product ORDER BY product`, period);
  const catalogue = new Map((await db.all("SELECT name, cost_price FROM products")).map((p) => [p.name.toLowerCase(), p.cost_price]));
  const rows = sold.map((r) => {
    const cost = catalogue.get(String(r.product).toLowerCase());
    const matched = cost !== undefined;
    const workers = Math.round(Number(r.revenue) * share);
    const costTotal = matched ? Number(r.qty) * cost : null;
    return { product: r.product, qty: Number(r.qty), revenue: Number(r.revenue), workers, cost_price: matched ? cost : null, cost: costTotal,
      profit: matched ? Number(r.revenue) - workers - costTotal : null, matched };
  });
  const sum = (k) => rows.reduce((t, r) => t + (r[k] || 0), 0);
  return { period, workers_rate: share, rows, totals: { revenue: sum("revenue"), workers: sum("workers"), cost: sum("cost"), profit: sum("profit"), unmatched: rows.filter((r) => !r.matched).length } };
}

module.exports = { list, names, create, update, remove, usage, profitReport, economics, officeStock, addStock, stockHistory, removeStock, editStock, setStock, removeLine };
