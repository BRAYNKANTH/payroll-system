// Selling like a till, and the stock behind it.
//
// Each morning the hub gives a seller their stock (stock_issues: a product and a quantity). During the day the seller records every
// sale on their phone (sale_lines): pick a product, set a quantity, tap Sell. The price is always the product's list price and a seller
// can never sell more than they have in hand. A seller's stock is everything given to them minus everything they sold, so what is left
// over carries on to the next day.
//
// A day's business total is the sum of that day's sale lines. It is kept in daily_log (business_amount), so pay, the live view and the
// reports work exactly as before. The seller adds the money handed in at the end of the day. Days entered this way are marked
// source = 'portal' and wait for the office to confirm them, like any day a seller enters.
const { withUser, httpError } = require("./db");
const svc = require("./service");
const sales = require("./sales");
const { teamOf, sellersWhere } = require("./teams");

const NOW = "now_iso()";
const MAX_QTY = 10_000;
const ISSUE_DAYS_BACK = 3; // the office may record a morning's stock up to this many days late

const num = (v) => Number(v) || 0;
const qty = (v, name = "Quantity") => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > MAX_QTY) throw httpError(400, `${name} must be a whole number from 1 to ${MAX_QTY.toLocaleString("en-GB")}`);
  return n;
};
const key = (id) => String(id);

// What a seller has, per product, on a day: carried over from before, given that day, sold that day, and what is left.
async function stockOf(db, employeeId, date) {
  const issued = await db.all(`SELECT product_id, SUM(CASE WHEN date = ? THEN qty ELSE 0 END) AS today, SUM(CASE WHEN date < ? THEN qty ELSE 0 END) AS before
    FROM stock_issues WHERE employee_id = ? AND date <= ? GROUP BY product_id`, date, date, employeeId, date);
  const sold = await db.all(`SELECT product_id, SUM(CASE WHEN date = ? THEN qty ELSE 0 END) AS today, SUM(CASE WHEN date < ? THEN qty ELSE 0 END) AS before
    FROM sale_lines WHERE employee_id = ? AND date <= ? GROUP BY product_id`, date, date, employeeId, date);
  // pieces of this seller's stock marked damaged (broken, expired) leave the stock like a sale, without any money
  const broken = await db.all(`SELECT product_id, SUM(CASE WHEN date = ? THEN qty ELSE 0 END) AS today, SUM(CASE WHEN date < ? THEN qty ELSE 0 END) AS before
    FROM stock_damage WHERE kind = 'seller' AND employee_id = ? AND date <= ? GROUP BY product_id`, date, date, employeeId, date);
  // unsold pieces the seller handed back to the hub leave the seller's stock too
  const handed = await db.all(`SELECT product_id, SUM(CASE WHEN date = ? THEN qty ELSE 0 END) AS today, SUM(CASE WHEN date < ? THEN qty ELSE 0 END) AS before
    FROM stock_returns WHERE employee_id = ? AND date <= ? GROUP BY product_id`, date, date, employeeId, date);
  const out = new Map();
  const slot = (id) => out.get(key(id)) || out.set(key(id), { product_id: Number(id), carried: 0, issued: 0, sold: 0, damaged: 0, returned: 0, left: 0 }).get(key(id));
  for (const r of issued) { const x = slot(r.product_id); x.carried += num(r.before); x.issued += num(r.today); }
  for (const r of sold) { const x = slot(r.product_id); x.carried -= num(r.before); x.sold += num(r.today); }
  for (const r of broken) { const x = slot(r.product_id); x.carried -= num(r.before); x.damaged += num(r.today); }
  for (const r of handed) { const x = slot(r.product_id); x.carried -= num(r.before); x.returned += num(r.today); }
  for (const x of out.values()) x.left = x.carried + x.issued - x.sold - x.damaged - x.returned;
  return out;
}

// ---------------------------------------------------------------- the seller's screen
async function state(db, user) {
  const s = await sales.myself(db, user);
  const date = sales.today();
  const stock = await stockOf(db, s.employee_id, date);
  const products = await db.all("SELECT id, name, list_price, status FROM products ORDER BY lower(name)");
  const lines = await db.all(`SELECT l.id, l.qty, l.unit_price, l.amount, l.created_at, l.created_by, p.name AS product
    FROM sale_lines l JOIN products p ON p.id = l.product_id WHERE l.employee_id = ? AND l.date = ? ORDER BY l.id DESC`, s.employee_id, date);
  const day = await db.get("SELECT source, confirmed_by, settled_amount, personal_minus FROM daily_log WHERE date = ? AND employee_id = ?", date, s.employee_id);
  const closed = await svc.isFinalized(db, date.slice(0, 7));
  // Once the office has recorded or confirmed the day, the seller can look but not change it.
  const locked = closed || !!(day && (day.source !== "portal" || day.confirmed_by));
  const list = products.map((p) => {
    const x = stock.get(key(p.id)) || { carried: 0, issued: 0, sold: 0, left: 0 };
    return { id: Number(p.id), name: p.name, price: num(p.list_price), active: p.status === "active", carried: x.carried, issued: x.issued, sold: x.sold, left: x.left };
  }).filter((p) => p.active || p.carried || p.issued || p.sold);
  const total = lines.reduce((t, l) => t + num(l.amount), 0);
  return {
    date, closed, locked, me: { employee_id: s.employee_id, name: s.name },
    products: list,
    lines: lines.map((l) => ({ id: Number(l.id), product: l.product, qty: l.qty, unit_price: num(l.unit_price), amount: num(l.amount), at: l.created_at, can_undo: !locked })),
    totals: { count: lines.length, qty: lines.reduce((t, l) => t + l.qty, 0), amount: total },
    day: { settled: day ? num(day.settled_amount) : 0, personal: day ? num(day.personal_minus) : 0, confirmed: !!(day && day.confirmed_by), recorded: !!day,
      not_handed_in: Math.max(0, total - (day ? num(day.settled_amount) : 0)) },
  };
}

// Keeps the day's row in daily_log in step with its sale lines. A day with no lines and nothing else on it is removed,
// because a row with no sales would still count as a day worked (and earn the food allowance).
async function syncDay(t, user, s, date) {
  const sum = num((await t.get("SELECT COALESCE(SUM(amount), 0) AS n FROM sale_lines WHERE employee_id = ? AND date = ?", s.employee_id, date)).n);
  const row = await t.get("SELECT id, settled_amount, personal_minus FROM daily_log WHERE employee_id = ? AND date = ?", s.employee_id, date);
  // the person's standing daily deduction (the sheets' "morning minus") goes on a new day; a day holding only that is still empty
  const standing = num((await t.get("SELECT daily_minus FROM staff WHERE employee_id = ?", s.employee_id))?.daily_minus);
  if (row) {
    if (sum === 0 && num(row.settled_amount) === 0 && (num(row.personal_minus) === 0 || num(row.personal_minus) === standing)) await t.run("DELETE FROM daily_log WHERE id = ?", row.id);
    else await t.run(`UPDATE daily_log SET business_amount = ?, updated_by = ?, updated_at = ${NOW} WHERE id = ?`, sum, user.username, row.id);
  } else if (sum > 0) {
    await t.run("INSERT INTO daily_log (date, employee_id, business_amount, settled_amount, personal_minus, created_by, source) VALUES (?,?,?,0,?,?, 'portal')", date, s.employee_id, sum, standing, user.username);
  }
  return sum;
}

async function assertOpenDay(t, s, date) {
  if (await svc.isFinalized(t, date.slice(0, 7))) throw httpError(409, "That month is closed");
  const row = await t.get("SELECT source, confirmed_by FROM daily_log WHERE employee_id = ? AND date = ?", s.employee_id, date);
  if (row && (row.source !== "portal" || row.confirmed_by)) throw httpError(409, "The office has already recorded today. Ask your hub head to change it");
}

// One sale: a product and a quantity, at the list price. Refused when it is more than the seller has left.
async function sell(db, user, body) {
  const s = await sales.myself(db, user);
  const n = qty(body.qty);
  const date = sales.today();
  const line = await withUser(db, user.username, async (t) => {
    await assertOpenDay(t, s, date);
    const p = await t.get("SELECT id, name, list_price, status FROM products WHERE id = ?", Number(body.product_id));
    if (!p || p.status !== "active") throw httpError(400, "Choose a product from the list");
    const have = (await stockOf(t, s.employee_id, date)).get(key(p.id))?.left || 0;
    if (have <= 0) throw httpError(409, `You have no ${p.name} left. Ask your hub for more stock`);
    if (n > have) throw httpError(409, `You only have ${have} ${p.name} left`);
    const price = num(p.list_price);
    const row = await t.get(`INSERT INTO sale_lines (date, employee_id, product_id, qty, unit_price, amount, created_by) VALUES (?,?,?,?,?,?,?) RETURNING id, qty, unit_price, amount`,
      date, s.employee_id, p.id, n, price, n * price, user.username);
    await syncDay(t, user, s, date);
    return { ...row, product: p.name };
  }, { lockKey: "pos:" + s.employee_id });
  return { line: { id: Number(line.id), product: line.product, qty: line.qty, unit_price: num(line.unit_price), amount: num(line.amount) }, state: await state(db, user) };
}

// A whole bill at once: several products, each with its quantity, saved together. Either every line is saved or none is.
// The same product listed twice is added up first, so the stock check sees the true total.
async function sellMany(db, user, body) {
  const s = await sales.myself(db, user);
  const want = new Map();
  for (const it of Array.isArray(body.items) ? body.items : []) {
    const id = Number(it.product_id);
    if (!Number.isInteger(id)) throw httpError(400, "Choose a product from the list");
    want.set(id, (want.get(id) || 0) + qty(it.qty));
  }
  if (!want.size) throw httpError(400, "Add at least one product to the bill");
  if (want.size > 100) throw httpError(400, "That bill is too long");
  const date = sales.today();
  const lines = await withUser(db, user.username, async (t) => {
    await assertOpenDay(t, s, date);
    const stock = await stockOf(t, s.employee_id, date);
    const out = [];
    for (const [id, n] of want) {
      const p = await t.get("SELECT id, name, list_price, status FROM products WHERE id = ?", id);
      if (!p || p.status !== "active") throw httpError(400, "Choose a product from the list");
      const have = stock.get(key(p.id))?.left || 0;
      if (have <= 0) throw httpError(409, `You have no ${p.name} left. Ask your hub for more stock`);
      if (n > have) throw httpError(409, `You only have ${have} ${p.name} left`);
      const price = num(p.list_price);
      const row = await t.get(`INSERT INTO sale_lines (date, employee_id, product_id, qty, unit_price, amount, created_by) VALUES (?,?,?,?,?,?,?) RETURNING id, qty, unit_price, amount`,
        date, s.employee_id, p.id, n, price, n * price, user.username);
      out.push({ id: Number(row.id), product: p.name, qty: row.qty, unit_price: num(row.unit_price), amount: num(row.amount) });
    }
    await syncDay(t, user, s, date);
    return out;
  }, { lockKey: "pos:" + s.employee_id });
  return { lines, amount: lines.reduce((x, l) => x + l.amount, 0), state: await state(db, user) };
}

// A seller takes back a sale they made today, while the office has not confirmed the day.
async function undo(db, user, id) {
  const s = await sales.myself(db, user);
  const date = sales.today();
  await withUser(db, user.username, async (t) => {
    await assertOpenDay(t, s, date);
    const row = await t.get("SELECT id FROM sale_lines WHERE id = ? AND employee_id = ? AND date = ?", Number(id), s.employee_id, date);
    if (!row) throw httpError(404, "That sale was not found for today");
    await t.run("DELETE FROM sale_lines WHERE id = ?", row.id);
    await syncDay(t, user, s, date);
  }, { lockKey: "pos:" + s.employee_id });
  return state(db, user);
}

// End of the day: the money handed in and any advance taken.
async function endOfDay(db, user, body) {
  const s = await sales.myself(db, user);
  const date = sales.today();
  const settled = sales.rupees("Money handed in", body.settled_amount);
  const personal = sales.rupees("Advance", body.personal_minus, { required: false });
  await withUser(db, user.username, async (t) => {
    await assertOpenDay(t, s, date);
    const row = await t.get("SELECT id, business_amount FROM daily_log WHERE employee_id = ? AND date = ?", s.employee_id, date);
    if (!row) throw httpError(409, "Record a sale first, then enter the money you handed in");
    sales.assertHandIn(settled, num(row.business_amount));
    await t.run(`UPDATE daily_log SET settled_amount = ?, personal_minus = ?, updated_by = ?, updated_at = ${NOW} WHERE id = ?`, settled, personal, user.username, row.id);
  }, { lockKey: "pos:" + s.employee_id });
  return state(db, user);
}

// ---------------------------------------------------------------- the office: giving stock out

async function checkSeller(db, id, scopeHub) {
  const s = await db.get(`SELECT s.employee_id, s.name, s.hub FROM staff s WHERE s.employee_id = ? AND ${sellersWhere}`, String(id || ""));
  if (!s) throw httpError(400, "Choose a seller who is active");
  if (scopeHub && s.hub !== scopeHub) throw httpError(403, "Outside your hub");
  return s;
}

// Who has what: every seller in the hub (or all hubs), with what they carry in, were given on `date`, and have sold.
async function morning(db, { date, hub }) {
  const day = String(date || sales.today());
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw httpError(400, "date must be YYYY-MM-DD");
  const people = await db.all(`SELECT s.employee_id, s.name, s.hub, s.staff_level, s.upline_id FROM staff s WHERE ${sellersWhere}${hub ? " AND s.hub = ?" : ""} ORDER BY s.hub, s.name`, ...(hub ? [hub] : []));
  const ids = people.map((p) => p.employee_id);
  const products = await db.all("SELECT id, name, list_price, status FROM products ORDER BY lower(name)");
  const pname = new Map(products.map((p) => [key(p.id), p.name]));
  const given = ids.length ? await db.all(`SELECT i.id, i.employee_id, i.product_id, i.qty, i.created_by FROM stock_issues i WHERE i.date = ? AND i.employee_id = ANY(?::text[]) ORDER BY i.id`, day, ids) : [];
  const before = ids.length ? await db.all(`SELECT employee_id, product_id, SUM(qty) AS n FROM stock_issues WHERE date < ? AND employee_id = ANY(?::text[]) GROUP BY employee_id, product_id`, day, ids) : [];
  const soldBefore = ids.length ? await db.all(`SELECT employee_id, product_id, SUM(qty) AS n FROM sale_lines WHERE date < ? AND employee_id = ANY(?::text[]) GROUP BY employee_id, product_id`, day, ids) : [];
  const soldToday = ids.length ? await db.all(`SELECT employee_id, product_id, SUM(qty) AS n FROM sale_lines WHERE date = ? AND employee_id = ANY(?::text[]) GROUP BY employee_id, product_id`, day, ids) : [];
  // pieces handed back to the hub or marked damaged leave the seller's stock too
  const outBefore = ids.length ? await db.all(`SELECT employee_id, product_id, SUM(qty) AS n FROM (
      SELECT employee_id, product_id, qty FROM stock_returns WHERE date < ? UNION ALL SELECT employee_id, product_id, qty FROM stock_damage WHERE kind = 'seller' AND date < ?) x
    WHERE employee_id = ANY(?::text[]) GROUP BY employee_id, product_id`, day, day, ids) : [];
  const outToday = ids.length ? await db.all(`SELECT employee_id, product_id, SUM(qty) AS n FROM (
      SELECT employee_id, product_id, qty FROM stock_returns WHERE date = ? UNION ALL SELECT employee_id, product_id, qty FROM stock_damage WHERE kind = 'seller' AND date = ?) x
    WHERE employee_id = ANY(?::text[]) GROUP BY employee_id, product_id`, day, day, ids) : [];
  const handedToday = ids.length ? await db.all(`SELECT id, employee_id, product_id, qty FROM stock_returns WHERE date = ? AND employee_id = ANY(?::text[]) ORDER BY id`, day, ids) : [];
  const carried = new Map(); // "employee|product" -> pieces carried in
  for (const r of before) carried.set(r.employee_id + "|" + key(r.product_id), num(r.n));
  for (const r of soldBefore) carried.set(r.employee_id + "|" + key(r.product_id), (carried.get(r.employee_id + "|" + key(r.product_id)) || 0) - num(r.n));
  for (const r of outBefore) carried.set(r.employee_id + "|" + key(r.product_id), (carried.get(r.employee_id + "|" + key(r.product_id)) || 0) - num(r.n));
  const outNow = new Map(outToday.map((r) => [r.employee_id + "|" + key(r.product_id), num(r.n)]));
  const sold = new Map(soldToday.map((r) => [r.employee_id + "|" + key(r.product_id), num(r.n)]));
  const allHubs = await db.all(`SELECT code, name, status FROM hubs ${hub ? "WHERE code = ?" : ""} ORDER BY code`, ...(hub ? [hub] : []));
  const pools = {};
  for (const h of allHubs) {
    const pool = await poolOf(db, h.code);
    pools[h.code] = products.filter((p) => p.status === "active").map((p) => ({ product_id: Number(p.id), product: p.name, left: Math.max(0, pool.get(key(p.id))?.left || 0) }));
  }
  const everyone = new Map((await db.all("SELECT employee_id, name, staff_level, upline_id FROM staff")).map((x) => [x.employee_id, x]));
  const out = {
    date: day,
    pools,
    products: products.filter((p) => p.status === "active").map((p) => ({ id: Number(p.id), name: p.name, price: num(p.list_price) })),
    sellers: people.map((p) => {
      const mine = given.filter((g) => g.employee_id === p.employee_id).map((g) => ({ id: Number(g.id), product_id: Number(g.product_id), product: pname.get(key(g.product_id)), qty: g.qty }));
      const keep = [...carried.entries()].filter(([k, n]) => k.startsWith(p.employee_id + "|") && n > 0).map(([k, n]) => ({ product_id: Number(k.split("|")[1]), product: pname.get(k.split("|")[1]), qty: n }));
      const soldPieces = [...sold.entries()].filter(([k]) => k.startsWith(p.employee_id + "|")).reduce((t, [, n]) => t + n, 0);
      // what the seller has now: carried over + given today - sold today, per product
      const has = new Map(keep.map((c) => [String(c.product_id), c.qty]));
      for (const g of mine) has.set(String(g.product_id), (has.get(String(g.product_id)) || 0) + g.qty);
      for (const [k, n] of sold) if (k.startsWith(p.employee_id + "|")) { const pid = k.split("|")[1]; has.set(pid, (has.get(pid) || 0) - n); }
      for (const [k, n] of outNow) if (k.startsWith(p.employee_id + "|")) { const pid = k.split("|")[1]; has.set(pid, (has.get(pid) || 0) - n); }
      const returned = handedToday.filter((g) => g.employee_id === p.employee_id).map((g) => ({ id: Number(g.id), product_id: Number(g.product_id), product: pname.get(key(g.product_id)), qty: g.qty }));
      const left = [...has.entries()].filter(([, n]) => n > 0).map(([pid, n]) => ({ product_id: Number(pid), product: pname.get(pid), qty: n })).sort((a, b) => b.qty - a.qty);
      return { employee_id: p.employee_id, name: p.name, hub: p.hub, staff_level: p.staff_level, team: teamOf(p, everyone), carried: keep, given: mine, returned, left, sold_pieces: soldPieces };
    }),
  };
  // One line per hub: its coacher (who gives the stock out), what is given today and who has none. The admin sees this instead of every seller.
  const coachers = await db.all("SELECT hub, employee_id, name FROM staff WHERE is_coacher AND status = 'active' ORDER BY employee_id");
  out.hubs = allHubs.map((h) => {
    const mine = out.sellers.filter((x) => x.hub === h.code);
    const c = coachers.find((x) => x.hub === h.code);
    return { code: h.code, name: h.name, status: h.status, coacher: c ? { employee_id: c.employee_id, name: c.name } : null, sellers: mine.length,
      given_pieces: mine.reduce((t, x) => t + x.given.reduce((n, g) => n + g.qty, 0), 0), without_stock: mine.filter((x) => !x.left.length).length };
  });
  return out;
}

// Give stock to several sellers of one hub in one go, all or nothing. `rows` is a list of { employee_id, lines: [{ product_id, qty }] }.
// Everything comes out of what the hub holds: the total for each product across all the sellers cannot be more than the hub has.
async function giveMany(db, user, body, scopeHub) {
  const rows = (Array.isArray(body.rows) ? body.rows : []).filter((r) => Array.isArray(r.lines) && r.lines.length);
  if (!rows.length) throw httpError(400, "Add at least one product");
  const sellers = [];
  for (const r of rows) sellers.push(await checkSeller(db, r.employee_id, scopeHub));
  const hubs = [...new Set(sellers.map((x) => x.hub))];
  if (hubs.length > 1) throw httpError(400, "Give stock to one hub at a time");
  const now = sales.today();
  const date = body.date ? String(body.date) : now;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) throw httpError(400, "date must be YYYY-MM-DD");
  if (date > now) throw httpError(400, "You cannot give stock for a day that has not happened yet");
  if (date < sales.addDays(now, -ISSUE_DAYS_BACK)) throw httpError(400, `Stock can be recorded up to ${ISSUE_DAYS_BACK} days back`);
  const note = String(body.note || "").trim().slice(0, 200) || null;
  await withUser(db, user.username, async (t) => {
    if (await svc.isFinalized(t, date.slice(0, 7))) throw httpError(409, "That month is closed");
    const want = new Map(), names = new Map();
    for (const r of rows) for (const l of r.lines) {
      const p = await t.get("SELECT id, name, status FROM products WHERE id = ?", Number(l.product_id));
      if (!p || p.status !== "active") throw httpError(400, "Choose products from the list");
      want.set(key(p.id), (want.get(key(p.id)) || 0) + qty(l.qty)); names.set(key(p.id), p.name);
    }
    const pool = await poolOf(t, hubs[0]);
    for (const [pid, n] of want) {
      const left = Math.max(0, pool.get(pid)?.left || 0);
      if (n > left) throw httpError(409, left ? `The hub has only ${left} ${names.get(pid)} left. Ask the office to send more stock` : `The hub has no ${names.get(pid)} left. Ask the office to send more stock`);
    }
    for (const [k, r] of rows.entries()) for (const l of r.lines) {
      await t.run("INSERT INTO stock_issues (date, employee_id, product_id, qty, note, created_by) VALUES (?,?,?,?,?,?)", date, sellers[k].employee_id, Number(l.product_id), qty(l.qty), note, user.username);
    }
  }, { lockKey: "hub:" + hubs[0] });
  return { given: rows.reduce((t, r) => t + r.lines.length, 0), sellers: rows.length, employee_id: sellers[0].employee_id, date };
}

// Give one seller their stock. `lines` is a list of { product_id, qty }.
const give = (db, user, body, scopeHub) => giveMany(db, user, { date: body.date, note: body.note, rows: [{ employee_id: body.employee_id, lines: body.lines }] }, scopeHub);

// The evening return: sellers hand their unsold pieces back to the hub. `rows` is a list of { employee_id, lines: [{ product_id, qty }] }, all or nothing.
// A seller can only hand back what they hold. The pieces leave the seller's stock and go back into the hub's, ready to give out the next morning.
async function returnMany(db, user, body, scopeHub) {
  const rows = (Array.isArray(body.rows) ? body.rows : []).filter((r) => Array.isArray(r.lines) && r.lines.length);
  if (!rows.length) throw httpError(400, "Choose at least one product to return");
  const sellers = [];
  for (const r of rows) sellers.push(await checkSeller(db, r.employee_id, scopeHub));
  const hubs = [...new Set(sellers.map((x) => x.hub))];
  if (hubs.length > 1) throw httpError(400, "Return stock to one hub at a time");
  const now = sales.today();
  const date = body.date ? String(body.date) : now;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) throw httpError(400, "date must be YYYY-MM-DD");
  if (date > now) throw httpError(400, "You cannot record a return for a day that has not happened yet");
  if (date < sales.addDays(now, -ISSUE_DAYS_BACK)) throw httpError(400, `Stock can be recorded up to ${ISSUE_DAYS_BACK} days back`);
  const note = String(body.note || "").trim().slice(0, 200) || null;
  let pieces = 0;
  await withUser(db, user.username, async (t) => {
    if (await svc.isFinalized(t, date.slice(0, 7))) throw httpError(409, "That month is closed");
    for (const [k, r] of rows.entries()) {
      const want = new Map(), names = new Map();
      for (const l of r.lines) {
        const p = await t.get("SELECT id, name FROM products WHERE id = ?", Number(l.product_id));
        if (!p) throw httpError(400, "Choose products from the list");
        want.set(key(p.id), (want.get(key(p.id)) || 0) + qty(l.qty)); names.set(key(p.id), p.name);
      }
      const have = await stockOf(t, sellers[k].employee_id, date);
      for (const [pid, n] of want) {
        const left = Math.max(0, have.get(pid)?.left || 0);
        if (n > left) throw httpError(409, left ? `${sellers[k].name} holds only ${left} ${names.get(pid)}, so ${n} cannot be returned` : `${sellers[k].name} holds no ${names.get(pid)}`);
        await t.run("INSERT INTO stock_returns (date, employee_id, product_id, qty, note, created_by) VALUES (?,?,?,?,?,?)", date, sellers[k].employee_id, Number(pid), n, note, user.username);
        pieces += n;
      }
    }
  }, { lockKey: "hub:" + hubs[0] });
  return { returned: pieces, sellers: rows.length, date };
}

// Change stock given to a seller: the pieces, the day or the note. Lowering is refused below what the seller has already sold, handed back or lost; raising is refused above what the hub holds.
async function editIssue(db, user, id, body, scopeHub) {
  const row = await db.get("SELECT i.*, s.hub FROM stock_issues i JOIN staff s ON s.employee_id = i.employee_id WHERE i.id = ?", Number(id));
  if (!row) throw httpError(404, "That stock line was not found");
  if (scopeHub && row.hub !== scopeHub) throw httpError(403, "Outside your hub");
  const n = body.qty === undefined ? row.qty : qty(body.qty);
  const now = sales.today();
  const date = body.date ? String(body.date) : row.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) throw httpError(400, "date must be YYYY-MM-DD");
  if (date > now) throw httpError(400, "You cannot give stock for a day that has not happened yet");
  if (date !== row.date && date < sales.addDays(now, -ISSUE_DAYS_BACK)) throw httpError(400, `Stock can be recorded up to ${ISSUE_DAYS_BACK} days back`);
  const note = body.note === undefined ? row.note : String(body.note || "").trim().slice(0, 200) || null;
  await withUser(db, user.username, async (t) => {
    for (const d of new Set([row.date, date])) if (await svc.isFinalized(t, d.slice(0, 7))) throw httpError(409, "That month is closed");
    const diff = n - row.qty;
    if (diff < 0) {
      const have = Math.max(0, (await stockOf(t, row.employee_id, now)).get(key(row.product_id))?.left || 0);
      if (have + diff < 0) throw httpError(409, `The seller has already sold, handed back or lost some of this stock: it can be lowered to ${row.qty - have} at the least`);
    } else if (diff > 0) {
      const left = Math.max(0, (await poolOf(t, row.hub)).get(key(row.product_id))?.left || 0);
      if (diff > left) throw httpError(409, left ? `The hub has only ${left} more of this product to give` : "The hub has none of this product left to give");
    }
    await t.run("UPDATE stock_issues SET qty = ?, date = ?, note = ? WHERE id = ?", n, date, note, row.id);
  }, { lockKey: "hub:" + row.hub });
  return { id: Number(row.id), qty: n, date, note };
}

// Change a return: the pieces or the note. Raising is refused above what the seller holds; lowering is refused when the hub has already given those pieces out again.
async function editReturn(db, user, id, body, scopeHub) {
  const row = await db.get("SELECT r.*, s.hub FROM stock_returns r JOIN staff s ON s.employee_id = r.employee_id WHERE r.id = ?", Number(id));
  if (!row) throw httpError(404, "That return was not found");
  if (scopeHub && row.hub !== scopeHub) throw httpError(403, "Outside your hub");
  const n = body.qty === undefined ? row.qty : qty(body.qty);
  const note = body.note === undefined ? row.note : String(body.note || "").trim().slice(0, 200) || null;
  await withUser(db, user.username, async (t) => {
    if (await svc.isFinalized(t, row.date.slice(0, 7))) throw httpError(409, "That month is closed");
    const diff = n - row.qty;
    if (diff > 0) {
      const have = Math.max(0, (await stockOf(t, row.employee_id, sales.today())).get(key(row.product_id))?.left || 0);
      if (diff > have) throw httpError(409, `The seller holds only ${have} more of this product, so the return cannot be raised to ${n}`);
    } else if (diff < 0) {
      const left = Math.max(0, (await poolOf(t, row.hub)).get(key(row.product_id))?.left || 0);
      if (-diff > left) throw httpError(409, "The hub has already given part of these pieces out again, so the return cannot be lowered");
    }
    await t.run("UPDATE stock_returns SET qty = ?, note = ? WHERE id = ?", n, note, row.id);
  }, { lockKey: "hub:" + row.hub });
  return { id: Number(row.id), qty: n, note };
}

// Undo a return recorded by mistake: the pieces go back to the seller. Refused when the hub has already given them out again.
async function removeReturn(db, user, id, scopeHub) {
  const row = await db.get("SELECT r.*, s.hub FROM stock_returns r JOIN staff s ON s.employee_id = r.employee_id WHERE r.id = ?", Number(id));
  if (!row) throw httpError(404, "That return was not found");
  if (scopeHub && row.hub !== scopeHub) throw httpError(403, "Outside your hub");
  await withUser(db, user.username, async (t) => {
    if (await svc.isFinalized(t, row.date.slice(0, 7))) throw httpError(409, "That month is closed");
    const left = Math.max(0, (await poolOf(t, row.hub)).get(key(row.product_id))?.left || 0);
    if (left < row.qty) throw httpError(409, "The hub has already given part of these pieces out again, so the return cannot be undone");
    await t.run("DELETE FROM stock_returns WHERE id = ?", row.id);
  }, { lockKey: "hub:" + row.hub });
  return { deleted: true };
}

// Take back a line of stock that was given by mistake. Refused when the seller has already sold it.
async function takeBack(db, user, id, scopeHub) {
  const row = await db.get("SELECT i.id, i.date, i.employee_id, i.product_id, i.qty FROM stock_issues i WHERE i.id = ?", Number(id));
  if (!row) throw httpError(404, "That stock line was not found");
  const hub = (await db.get("SELECT hub FROM staff WHERE employee_id = ?", row.employee_id))?.hub;
  if (scopeHub && hub !== scopeHub) throw httpError(403, "Outside your hub");
  await withUser(db, user.username, async (t) => {
    if (await svc.isFinalized(t, row.date.slice(0, 7))) throw httpError(409, "That month is closed");
    const have = (await stockOf(t, row.employee_id, sales.today())).get(key(row.product_id))?.left || 0;
    if (have < row.qty) throw httpError(409, "The seller has already sold some of this stock, so it cannot be taken back");
    await t.run("DELETE FROM stock_issues WHERE id = ?", row.id);
  }, { lockKey: "pos:" + row.employee_id });
  return { deleted: true };
}

// What a hub holds, per product: everything the office sent minus everything its coacher gave to sellers.
async function poolOf(db, hub) {
  const got = await db.all("SELECT product_id, SUM(qty) AS n FROM hub_issues WHERE hub = ? GROUP BY product_id", hub);
  const out = await db.all("SELECT i.product_id, SUM(i.qty) AS n FROM stock_issues i JOIN staff s ON s.employee_id = i.employee_id WHERE s.hub = ? GROUP BY i.product_id", hub);
  const broken = await db.all("SELECT product_id, SUM(qty) AS n FROM stock_damage WHERE kind = 'hub' AND hub = ? GROUP BY product_id", hub);
  const back = await db.all("SELECT r.product_id, SUM(r.qty) AS n FROM stock_returns r JOIN staff s ON s.employee_id = r.employee_id WHERE s.hub = ? GROUP BY r.product_id", hub);
  const pool = new Map();
  const slot = (id) => pool.get(key(id)) || pool.set(key(id), { product_id: Number(id), received: 0, given: 0, damaged: 0, left: 0 }).get(key(id));
  for (const r of got) slot(r.product_id).received += num(r.n);
  for (const r of out) slot(r.product_id).given += num(r.n);
  for (const r of back) slot(r.product_id).given -= num(r.n); // what the sellers handed back is no longer with them
  for (const r of broken) slot(r.product_id).damaged += num(r.n);
  for (const x of pool.values()) x.left = x.received - x.given - x.damaged;
  return pool;
}

// One hub's stock in detail, for its coacher or stock keeper: per product what came from the office, what was given out, what the hub and the sellers
// hold and what sold today; per seller what they hold; and the latest stock received and given out.
async function stockOverview(db, { hub, date, from, to } = {}) {
  const h = await db.get("SELECT code, name, status FROM hubs WHERE code = ?", String(hub || ""));
  if (!h) throw httpError(400, "Choose a hub");
  // The date range the page is filtered to. Without one it is the single day asked for (today by default), as before.
  const asked = !!(from || to);
  const dayRe = /^\d{4}-\d{2}-\d{2}$/;
  const rFrom = String(from || to || date || sales.today()), rTo = String(to || from || date || sales.today());
  if (!dayRe.test(rFrom) || !dayRe.test(rTo) || isNaN(Date.parse(rFrom)) || isNaN(Date.parse(rTo))) throw httpError(400, "from and to must be YYYY-MM-DD");
  if (rFrom > rTo) throw httpError(400, "The start date is after the end date");
  if ((Date.parse(rTo) - Date.parse(rFrom)) / 864e5 > 366) throw httpError(400, "Choose a range of at most a year");
  const day = rTo;
  const products = await db.all("SELECT id, name, list_price, status FROM products ORDER BY lower(name)");
  const pname = new Map(products.map((p) => [key(p.id), p.name]));
  const pool = await poolOf(db, h.code);
  const people = await db.all(`SELECT s.employee_id, s.name, s.staff_level, s.upline_id FROM staff s WHERE ${sellersWhere} AND s.hub = ? ORDER BY s.name`, h.code);
  const everyone = new Map((await db.all("SELECT employee_id, name, staff_level, upline_id FROM staff WHERE hub = ?", h.code)).map((x) => [x.employee_id, x]));
  const ids = people.map((p) => p.employee_id);
  // every seller's stock: given minus sold, up to today (carried over) plus what moved today
  const per = new Map();
  for (const p of people) per.set(p.employee_id, await stockOf(db, p.employee_id, day));
  const soldAll = await db.all("SELECT l.product_id, SUM(l.qty) AS n FROM sale_lines l JOIN staff s ON s.employee_id = l.employee_id WHERE s.hub = ? AND l.date <= ? GROUP BY l.product_id", h.code, day);
  const soldMonth = await db.all("SELECT l.product_id, SUM(l.qty) AS n FROM sale_lines l JOIN staff s ON s.employee_id = l.employee_id WHERE s.hub = ? AND l.date >= ? AND l.date <= ? GROUP BY l.product_id", h.code, day.slice(0, 7) + "-01", day);
  const sold = new Map(soldAll.map((r) => [key(r.product_id), num(r.n)]));
  const month = new Map(soldMonth.map((r) => [key(r.product_id), num(r.n)]));
  // What moved inside the chosen range, per product and per seller (the numbers that change with the date filter).
  const inRange = (table) => db.all(`SELECT t.product_id, t.employee_id, SUM(t.qty) AS n FROM ${table} t JOIN staff s ON s.employee_id = t.employee_id
    WHERE s.hub = ? AND t.date >= ? AND t.date <= ? GROUP BY t.product_id, t.employee_id`, h.code, rFrom, rTo);
  const beforeRange = (table) => db.all(`SELECT t.employee_id, SUM(t.qty) AS n FROM ${table} t JOIN staff s ON s.employee_id = t.employee_id
    WHERE s.hub = ? AND t.date < ? GROUP BY t.employee_id`, h.code, rFrom);
  const [givenIn, soldIn, givenBefore, soldBefore] = await Promise.all([inRange("stock_issues"), inRange("sale_lines"), beforeRange("stock_issues"), beforeRange("sale_lines")]);
  const receivedIn = await db.all("SELECT product_id, SUM(qty) AS n FROM hub_issues WHERE hub = ? AND date >= ? AND date <= ? GROUP BY product_id", h.code, rFrom, rTo);
  const sumBy = (rows, k) => rows.reduce((m, r) => m.set(key(r[k]), (m.get(key(r[k])) || 0) + num(r.n)), new Map());
  const pGiven = sumBy(givenIn, "product_id"), pSold = sumBy(soldIn, "product_id"), pReceived = sumBy(receivedIn, "product_id");
  const eGiven = sumBy(givenIn, "employee_id"), eSold = sumBy(soldIn, "employee_id");
  const eCarried = new Map();
  for (const r of givenBefore) eCarried.set(key(r.employee_id), (eCarried.get(key(r.employee_id)) || 0) + num(r.n));
  for (const r of soldBefore) eCarried.set(key(r.employee_id), (eCarried.get(key(r.employee_id)) || 0) - num(r.n));
  const rows = products.map((p) => {
    const x = pool.get(key(p.id)) || { received: 0, given: 0, left: 0 };
    let withSellers = 0, today = 0, givenToday = 0;
    for (const m of per.values()) { const s = m.get(key(p.id)); if (s) { withSellers += s.left; today += s.sold; givenToday += s.issued; } }
    return { product_id: Number(p.id), product: p.name, price: num(p.list_price), status: p.status, received: x.received, given: x.given, in_hub: x.left, with_sellers: withSellers,
      given_today: givenToday, sold_today: today, sold_month: month.get(key(p.id)) || 0, sold_total: sold.get(key(p.id)) || 0,
      received_in: pReceived.get(key(p.id)) || 0, given_in: pGiven.get(key(p.id)) || 0, sold_in: pSold.get(key(p.id)) || 0 };
  }).filter((r) => r.received || r.given || r.with_sellers); // products with no stock movement here are left out, so the list stays short
  const sellers = people.map((p) => {
    const m = per.get(p.employee_id);
    let carried = 0, givenToday = 0, soldToday = 0, left = 0;
    const items = [];
    for (const [pid, s] of m) { carried += s.carried; givenToday += s.issued; soldToday += s.sold; left += s.left; if (s.left > 0) items.push({ product: pname.get(key(pid)), left: s.left }); }
    items.sort((a, b) => b.left - a.left);
    return { employee_id: p.employee_id, name: p.name, staff_level: p.staff_level, team: teamOf(p, everyone), carried, given_today: givenToday, sold_today: soldToday, left, items,
      carried_in: eCarried.get(key(p.employee_id)) || 0, given_in: eGiven.get(key(p.employee_id)) || 0, sold_in: eSold.get(key(p.employee_id)) || 0 };
  });
  // With a date range chosen, the lists show what happened in that range; otherwise the latest 20 as before.
  const received = await db.all(`SELECT id, date, product_id, qty, note, created_by FROM hub_issues WHERE hub = ?${asked ? " AND date >= ? AND date <= ?" : ""} ORDER BY date DESC, id DESC LIMIT ${asked ? 200 : 20}`,
    ...(asked ? [h.code, rFrom, rTo] : [h.code]));
  const gave = ids.length ? await db.all(`SELECT i.id, i.date, i.employee_id, i.product_id, i.qty, i.created_by FROM stock_issues i WHERE i.employee_id = ANY(?::text[])${asked ? " AND i.date >= ? AND i.date <= ?" : ""} ORDER BY i.date DESC, i.id DESC LIMIT ${asked ? 200 : 20}`,
    ...(asked ? [ids, rFrom, rTo] : [ids])) : [];
  const nameOf = new Map(people.map((p) => [p.employee_id, p.name]));
  const sum = (f) => rows.reduce((t, r) => t + f(r), 0);
  return {
    hub: { code: h.code, name: h.name }, date: day, range: { from: rFrom, to: rTo },
    totals: { received: sum((r) => r.received), given: sum((r) => r.given), in_hub: sum((r) => r.in_hub), with_sellers: sum((r) => r.with_sellers), sold_today: sum((r) => r.sold_today), given_today: sum((r) => r.given_today),
      received_in: sum((r) => r.received_in), given_in: sum((r) => r.given_in), sold_in: sum((r) => r.sold_in) },
    products: rows, sellers,
    received: received.map((r) => ({ id: Number(r.id), date: r.date, product: pname.get(key(r.product_id)), qty: r.qty, note: r.note, by: r.created_by })),
    gave: gave.map((r) => ({ id: Number(r.id), date: r.date, seller: nameOf.get(r.employee_id) || r.employee_id, product: pname.get(key(r.product_id)), qty: r.qty, by: r.created_by })),
  };
}

// The office's view: for every hub (or only the signed-in user's hub) the stock it holds and the latest stock sent to it.
async function hubSupply(db, { hub } = {}) {
  const hubs = await db.all(`SELECT code, name, status FROM hubs ${hub ? "WHERE code = ?" : ""} ORDER BY code`, ...(hub ? [hub] : []));
  const products = await db.all("SELECT id, name, list_price, status FROM products WHERE status = 'active' ORDER BY lower(name)");
  const pname = new Map((await db.all("SELECT id, name FROM products")).map((p) => [key(p.id), p.name]));
  const out = [];
  for (const h of hubs) {
    const pool = await poolOf(db, h.code);
    const recent = await db.all("SELECT id, date, product_id, qty, note, created_by FROM hub_issues WHERE hub = ? ORDER BY id DESC LIMIT 12", h.code);
    out.push({ code: h.code, name: h.name, status: h.status,
      stock: products.map((p) => { const x = pool.get(key(p.id)) || { received: 0, given: 0, left: 0 }; return { product_id: Number(p.id), product: p.name, price: num(p.list_price), received: x.received, given: x.given, left: Math.max(0, x.left) }; }),
      recent: recent.map((r) => ({ id: Number(r.id), date: r.date, product: pname.get(key(r.product_id)), qty: r.qty, note: r.note, by: r.created_by })) });
  }
  const office = await require("./products").officeStock(db);
  return { hubs: out, office: products.map((p) => ({ product_id: Number(p.id), left: Math.max(0, office.get(key(p.id))?.left || 0) })) };
}

// The admin sends stock to a hub. `lines` is a list of { product_id, qty }.
async function giveToHub(db, user, body) {
  const hub = await db.get("SELECT code FROM hubs WHERE code = ?", String(body.hub || ""));
  if (!hub) throw httpError(400, "Choose a hub");
  const now = sales.today();
  const date = body.date ? String(body.date) : now;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) throw httpError(400, "date must be YYYY-MM-DD");
  if (date > now) throw httpError(400, "You cannot send stock for a day that has not happened yet");
  const lines = Array.isArray(body.lines) ? body.lines : [];
  if (!lines.length) throw httpError(400, "Add at least one product");
  const note = String(body.note || "").trim().slice(0, 200) || null;
  await withUser(db, user.username, async (t) => {
    if (await svc.isFinalized(t, date.slice(0, 7))) throw httpError(409, "That month is closed");
    // The office can send only what it holds: all lines of one product together cannot be more than the office has.
    const want = new Map(), pname = new Map();
    for (const l of lines) {
      const p = await t.get("SELECT id, name, status FROM products WHERE id = ?", Number(l.product_id));
      if (!p || p.status !== "active") throw httpError(400, "Choose products from the list");
      want.set(key(p.id), (want.get(key(p.id)) || 0) + qty(l.qty)); pname.set(key(p.id), p.name);
    }
    const office = await require("./products").officeStock(t);
    for (const [pid, n] of want) {
      const left = Math.max(0, office.get(pid)?.left || 0);
      if (n > left) throw httpError(409, left ? `The office has only ${left} ${pname.get(pid)} left. Add stock to the product first` : `The office has no ${pname.get(pid)} left. Add stock to the product first`);
    }
    for (const l of lines) {
      const p = { id: Number(l.product_id) };
      await t.run("INSERT INTO hub_issues (date, hub, product_id, qty, note, created_by) VALUES (?,?,?,?,?,?)", date, hub.code, p.id, qty(l.qty), note, user.username);
    }
  }, { lockKey: "office-stock" });
  return { sent: lines.length, hub: hub.code, date };
}

// Take back stock sent to a hub by mistake. Refused when the coacher has already given some of it to sellers.
// Correct a delivery to a hub (the pieces, the day or the note), without taking it back and sending it again. The hub cannot end up holding
// less than it has already given to sellers, and the office cannot send more than it holds.
async function editHubIssue(db, user, id, body) {
  const row = await db.get("SELECT id, date, hub, product_id, qty, note FROM hub_issues WHERE id = ?", Number(id));
  if (!row) throw httpError(404, "That stock line was not found");
  const n = body.qty === undefined ? row.qty : qty(body.qty);
  const date = body.date ? String(body.date) : row.date;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || isNaN(Date.parse(date))) throw httpError(400, "date must be YYYY-MM-DD");
  if (date > sales.today()) throw httpError(400, "You cannot date stock in the future");
  const note = body.note === undefined ? row.note : String(body.note || "").trim().slice(0, 200) || null;
  await withUser(db, user.username, async (t) => {
    for (const d of new Set([row.date, date])) if (await svc.isFinalized(t, d.slice(0, 7))) throw httpError(409, "That month is closed");
    const diff = n - row.qty;
    if (diff < 0) {
      const left = (await poolOf(t, row.hub)).get(key(row.product_id))?.left || 0;
      if (left + diff < 0) throw httpError(409, `The hub has already given out or lost part of this stock: it can be lowered to ${row.qty - left} at the least`);
    } else if (diff > 0) {
      const office = (await require("./products").officeStock(t)).get(key(row.product_id))?.left || 0;
      if (diff > office) throw httpError(409, `The office has only ${Math.max(0, office)} more to send. Add stock to the product first`);
    }
    await t.run("UPDATE hub_issues SET qty = ?, date = ?, note = ? WHERE id = ?", n, date, note, row.id);
  }, { lockKey: "office-stock" });
  return { id: row.id, qty: n, date, note };
}
async function takeFromHub(db, user, id) {
  const row = await db.get("SELECT id, date, hub, product_id, qty FROM hub_issues WHERE id = ?", Number(id));
  if (!row) throw httpError(404, "That stock line was not found");
  await withUser(db, user.username, async (t) => {
    if (await svc.isFinalized(t, row.date.slice(0, 7))) throw httpError(409, "That month is closed");
    const left = (await poolOf(t, row.hub)).get(key(row.product_id))?.left || 0;
    if (left < row.qty) throw httpError(409, "Part of this stock has already been given to sellers, so it cannot be taken back");
    await t.run("DELETE FROM hub_issues WHERE id = ?", row.id);
  }, { lockKey: "hub:" + row.hub });
  return { deleted: true };
}

// ---------------------------------------------------------------- the coacher enters a seller's bill
// For a seller who cannot use the till (no phone, no signal), the hub's coacher enters the day's bill: the products and the pieces sold.
// It is the same sale lines as the till makes, so the seller's stock, the weekly stock sheet and the product reports are right, and the
// day's business is the bill's total. The day is the office's entry (not waiting for confirmation).
const BILL_DAYS_BACK = 14;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
// The coacher may go 14 days back; the admin (no hub of their own) may enter a bill for any earlier day of a month that is still open.
const billDate = (raw, user) => {
  const date = String(raw || sales.today());
  if (!DATE_RE.test(date) || isNaN(Date.parse(date))) throw httpError(400, "The date must look like 2026-11-18");
  if (date > sales.today()) throw httpError(400, "You cannot enter a day that has not happened yet");
  if (user?.hub && date < sales.addDays(sales.today(), -BILL_DAYS_BACK)) throw httpError(400, `A bill can be entered up to ${BILL_DAYS_BACK} days back`);
  return date;
};
// The hub's coacher enters for their own hub; the admin names the hub. (Both may enter and correct the sellers' daily sales.)
const hubOf = (user, asked) => {
  const hub = user.hub || String(asked || "");
  if (!hub) throw httpError(400, "Choose the hub");
  if (user.hub && asked && String(asked) !== user.hub) throw httpError(403, "Outside your hub");
  return hub;
};

// The sellers of the hub with what each sold that day, and for the chosen seller: products with the stock left, today's lines and the day.
async function billState(db, user, { employee_id, date: rawDate, hub: askedHub } = {}) {
  const hub = hubOf(user, askedHub);
  const date = billDate(rawDate, user);
  const sellers = (await db.all(`SELECT s.employee_id, s.name, s.staff_level, s.upline_id FROM staff s WHERE ${sellersWhere} AND s.hub = ? ORDER BY lower(s.name)`, hub)).map((s) => ({ ...s }));
  const dayRows = new Map((await db.all("SELECT d.employee_id, d.business_amount, d.settled_amount FROM daily_log d JOIN staff s USING (employee_id) WHERE d.date = ? AND s.hub = ?", date, hub))
    .map((r) => [r.employee_id, r]));
  const withLines = new Set((await db.all("SELECT DISTINCT l.employee_id FROM sale_lines l JOIN staff s USING (employee_id) WHERE l.date = ? AND s.hub = ?", date, hub)).map((r) => r.employee_id));
  const list = sellers.map((s) => ({ employee_id: s.employee_id, name: s.name, staff_level: s.staff_level, business: num(dayRows.get(s.employee_id)?.business_amount), entered: dayRows.has(s.employee_id), by_products: withLines.has(s.employee_id) }));
  const out = { date, closed: await svc.isFinalized(db, date.slice(0, 7)), sellers: list, seller: null };
  if (!employee_id) return out;
  const s = await checkSeller(db, employee_id, hub);
  const stock = await stockOf(db, s.employee_id, date);
  const products = await db.all("SELECT id, name, list_price, status FROM products ORDER BY lower(name)");
  out.seller = { employee_id: s.employee_id, name: s.name };
  out.products = products.map((p) => {
    const x = stock.get(key(p.id)) || { carried: 0, issued: 0, sold: 0, left: 0 };
    return { id: Number(p.id), name: p.name, price: num(p.list_price), active: p.status === "active", carried: x.carried, issued: x.issued, sold: x.sold, left: x.left };
  }).filter((p) => p.active || p.carried || p.issued || p.sold);
  out.lines = (await db.all(`SELECT l.id, l.qty, l.unit_price, l.amount, l.created_by, p.name AS product FROM sale_lines l JOIN products p ON p.id = l.product_id
    WHERE l.employee_id = ? AND l.date = ? ORDER BY l.id`, s.employee_id, date)).map((l) => ({ id: Number(l.id), product: l.product, qty: l.qty, unit_price: num(l.unit_price), amount: num(l.amount), by: l.created_by }));
  const day = await db.get("SELECT business_amount, settled_amount, personal_minus, source, confirmed_by FROM daily_log WHERE employee_id = ? AND date = ?", s.employee_id, date);
  const linesSum = out.lines.reduce((t, l) => t + l.amount, 0);
  out.day = { recorded: !!day, business: day ? num(day.business_amount) : 0, settled: day ? num(day.settled_amount) : 0, personal: day ? num(day.personal_minus) : 0,
    typed_total: day && num(day.business_amount) > 0 && num(day.business_amount) !== linesSum ? num(day.business_amount) : 0 };
  return out;
}

// Saves a bill: every line or none. Same checks as the till: only products the seller holds, never more than they have in hand.
async function billFor(db, user, body) {
  const hub = hubOf(user, body.hub);
  const s = await checkSeller(db, body.employee_id, hub);
  const date = billDate(body.date, user);
  const want = new Map();
  for (const it of Array.isArray(body.items) ? body.items : []) {
    const id = Number(it.product_id);
    if (!Number.isInteger(id)) throw httpError(400, "Choose a product from the list");
    want.set(id, (want.get(id) || 0) + qty(it.qty));
  }
  if (!want.size) throw httpError(400, "Add at least one product to the bill");
  const handedRaw = body.settled_amount === undefined || body.settled_amount === null || String(body.settled_amount).trim() === "" ? null : sales.rupees("Cash handed in", body.settled_amount);
  const result = await withUser(db, user.username, async (t) => {
    if (await svc.isFinalized(t, date.slice(0, 7))) throw httpError(409, "That month is closed");
    const stock = await stockOf(t, s.employee_id, date);
    const before = num((await t.get("SELECT COALESCE(SUM(amount), 0) AS n FROM sale_lines WHERE employee_id = ? AND date = ?", s.employee_id, date)).n);
    const row = await t.get("SELECT id, business_amount, settled_amount, personal_minus FROM daily_log WHERE employee_id = ? AND date = ?", s.employee_id, date);
    if (row && num(row.business_amount) > 0 && num(row.business_amount) !== before && body.confirm_replace !== true && body.confirm_replace !== "true") {
      throw httpError(409, `REPLACE: that day already has Rs ${(num(row.business_amount) / 100).toLocaleString("en-GB", { minimumFractionDigits: 2 })} typed on the daily sheet without products. Saving this bill replaces that total with the bill's total.`);
    }
    const lines = [];
    for (const [id, n] of want) {
      const p = await t.get("SELECT id, name, list_price, status FROM products WHERE id = ?", id);
      if (!p || p.status !== "active") throw httpError(400, "Choose a product from the list");
      const have = stock.get(key(p.id))?.left || 0;
      if (have <= 0) throw httpError(409, `${s.name} has no ${p.name} left. Give them stock first`);
      if (n > have) throw httpError(409, `${s.name} only has ${have} ${p.name} left`);
      const price = num(p.list_price);
      const made = await t.get(`INSERT INTO sale_lines (date, employee_id, product_id, qty, unit_price, amount, created_by) VALUES (?,?,?,?,?,?,?) RETURNING id, qty, unit_price, amount`,
        date, s.employee_id, p.id, n, price, n * price, user.username);
      lines.push({ id: Number(made.id), product: p.name, qty: made.qty, unit_price: num(made.unit_price), amount: num(made.amount) });
    }
    const total = num((await t.get("SELECT COALESCE(SUM(amount), 0) AS n FROM sale_lines WHERE employee_id = ? AND date = ?", s.employee_id, date)).n);
    if (handedRaw !== null && handedRaw > total) throw httpError(400, "The cash handed in cannot be more than the bill's total");
    if (row) {
      await t.run(`UPDATE daily_log SET business_amount = ?, settled_amount = ?, updated_by = ?, updated_at = ${NOW} WHERE id = ?`, total, handedRaw ?? num(row.settled_amount), user.username, row.id);
    } else {
      const standing = num((await t.get("SELECT daily_minus FROM staff WHERE employee_id = ?", s.employee_id))?.daily_minus);
      await t.run("INSERT INTO daily_log (date, employee_id, business_amount, settled_amount, personal_minus, created_by) VALUES (?,?,?,?,?,?)", date, s.employee_id, total, handedRaw ?? 0, standing, user.username);
    }
    return { lines, amount: lines.reduce((x, l) => x + l.amount, 0), day_total: total };
  }, { lockKey: "pos:" + s.employee_id });
  return { ...result, state: await billState(db, user, { employee_id: s.employee_id, date, hub }) };
}

// Takes one line of a bill away (a mistake), and puts the day's total right.
async function removeBillLine(db, user, id) {
  const line = await db.get("SELECT l.id, l.date, l.employee_id, s.hub FROM sale_lines l JOIN staff s ON s.employee_id = l.employee_id WHERE l.id = ?", Number(id));
  if (!line) throw httpError(404, "That line was not found");
  hubOf(user, line.hub);
  await withUser(db, user.username, async (t) => {
    if (await svc.isFinalized(t, line.date.slice(0, 7))) throw httpError(409, "That month is closed");
    await t.run("DELETE FROM sale_lines WHERE id = ?", line.id);
    // with no product left on the day there is nothing to have handed in: the cash goes back to 0 (the day is removed if nothing else is on it)
    const left = num((await t.get("SELECT COALESCE(SUM(amount), 0) AS n FROM sale_lines WHERE employee_id = ? AND date = ?", line.employee_id, line.date)).n);
    if (left === 0) await t.run("UPDATE daily_log SET settled_amount = 0 WHERE employee_id = ? AND date = ?", line.employee_id, line.date);
    await syncDay(t, user, { employee_id: line.employee_id }, line.date);
  }, { lockKey: "pos:" + line.employee_id });
  return billState(db, user, { employee_id: line.employee_id, date: line.date, hub: line.hub });
}

module.exports = { editHubIssue, billState, billFor, removeBillLine, state, sell, sellMany, undo, endOfDay, morning, give, giveMany, stockOverview, takeBack, stockOf, poolOf, hubSupply, giveToHub, takeFromHub, returnMany, removeReturn, editIssue, editReturn };
