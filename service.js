// Orchestration: loads source rows, runs the engine, stores summaries, handles approval workflow.
const crypto = require("crypto");
const { withUser, getSettings, httpError } = require("./db");
const engine = require("./engine");
const loans = require("./loans");

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NOW = "now_iso()";

function assertPeriod(period) {
  if (!PERIOD_RE.test(period || "")) throw httpError(400, `Invalid period "${period}" (expected YYYY-MM)`);
}
async function isFinalized(db, period) {
  return (await db.get("SELECT status FROM periods WHERE period = ?", period))?.status === "finalized";
}

// ---------------------------------------------------------------- data entry

// Field types: text, money (Rs in, cents stored), rate (fraction 0..1), int, date, period, enum
const ENTITIES = {
  hubs: {
    table: "hubs", key: "code", keyType: "text",
    fields: {
      code: { type: "text", required: true, createOnly: true, check: (v) => { if (!/^[A-Za-z0-9-]{2,12}$/.test(v)) throw new Error("Hub code must be 2–12 letters/numbers"); } },
      name: { type: "text", required: true },
      location: { type: "text" },
      phone: { type: "text" },
      status: { type: "enum", values: ["active", "inactive"] },
    },
  },
  staff: {
    table: "staff", key: "employee_id", keyType: "text",
    fields: {
      employee_id: { type: "text", required: true, createOnly: true, check: (v) => { if (!/^[A-Za-z0-9._-]{1,20}$/.test(v)) throw new Error("Employee ID must be 1–20 letters/numbers"); } },
      name: { type: "text", required: true },
      role: { type: "enum", values: ["guy", "manager"] }, // derived from staff_level when that is given
      hub: { type: "text", required: true },
      phone: { type: "text" },
      nic: { type: "text" },
      join_date: { type: "date" },
      leave_date: { type: "date" },   // set by "mark as left" (people.js); cleared when re-hired
      leave_reason: { type: "text" },
      staff_level: { type: "enum", values: ["distributor", "supervisor", "manager", "promoting_manager", "coacher"] },
      stock_keeper: { type: "bool" }, // a manager who may handle the stock of the whole hub
      is_coacher: { type: "bool" }, // the tag: this manager or promoting manager heads their hub (one per hub)
      opening_balance: { type: "money" }, // balance brought forward when payroll starts; negative = money owed
      upline_id: { type: "text" },
      manager_id: { type: "text" },
      basic_pay: { type: "money" },
      target: { type: "money" },
      commission_rate: { type: "rate" },
      pay_scheme: { type: "enum", values: ["over_target", "tiered"] },
      base_commission_rate: { type: "rate" },
      food_per_day: { type: "money" },
      food_min_days: { type: "int" },
      daily_minus: { type: "money" }, // taken off every day they work, filled in as the personal minus on a new day (the sheets' "morning minus")
      security_deduction_rule: { type: "text", check: (v) => engine.parseSecurityRule(v) },
      bank_name: { type: "text" },
      bank_code: { type: "text" },
      branch_code: { type: "text" },
      bank_account_no: { type: "text", check: (v) => { if (v && !/^\d{4,20}$/.test(v)) throw new Error("bank_account_no must be 4–20 digits"); } },
      status: { type: "enum", values: ["active", "inactive"] },
    },
  },
  daily: {
    table: "daily_log", key: "id", periodCol: "left(date, 7)", dateCol: "date",
    fields: {
      date: { type: "date", required: true },
      employee_id: { type: "text", required: true },
      business_amount: { type: "money", required: true },
      settled_amount: { type: "money", required: true },
      personal_minus: { type: "money" },
      notes: { type: "text" },
    },
  },
  weekly: {
    table: "weekly_log", key: "id", periodCol: "left(week_start, 7)", dateCol: "week_start",
    fields: {
      week_start: { type: "date", required: true },
      week_end: { type: "date", required: true },
      manager_id: { type: "text", required: true },
      business_total: { type: "money", required: true },
      profit_percent: { type: "rate" }, // left blank on a new row → the commission rule in Settings decides
      rent: { type: "money" },
      hub_fee: { type: "money" },
      security_cost: { type: "money" },
      personal_draw: { type: "money" },
    },
  },
  stock: {
    table: "stock_recon", key: "id", periodCol: "period",
    fields: {
      period: { type: "period", required: true },
      employee_id: { type: "text", required: true },
      product: { type: "text", required: true },
      opening_stock: { type: "int", required: true },
      issued: { type: "int" },
      sold: { type: "int" },
      counted_stock: { type: "int", required: true },
      unit_price: { type: "money", required: true },
    },
  },
  hubstock: {
    table: "hub_stock", key: "id", periodCol: "period", byHub: true,
    fields: {
      period: { type: "period", required: true },
      hub: { type: "text", required: true },
      product: { type: "text", required: true },
      opening_stock: { type: "int", required: true },
      received: { type: "int" },
      issued: { type: "int" },
      counted_stock: { type: "int", required: true },
      unit_price: { type: "money", required: true },
    },
  },
  allowances: {
    table: "allowances", key: "id", periodCol: "period",
    fields: {
      period: { type: "period", required: true },
      employee_id: { type: "text", required: true },
      description: { type: "text", required: true },
      amount: { type: "money", required: true },
    },
  },
};

function coerce(name, spec, raw) {
  if (raw === undefined) return undefined;
  if (spec.type === "bool") return raw === true || raw === 1 || raw === "1" || raw === "true" || raw === "on"; // a yes/no tick box: anything else is no
  if (raw === null || raw === "") {
    if (spec.required) throw httpError(400, `${name} is required`);
    return spec.type === "text" ? null : ["rate", "money", "int"].includes(spec.type) ? 0 : null;
  }
  switch (spec.type) {
    case "money": {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw httpError(400, `${name} must be a number`);
      return Math.round(n * 100);
    }
    case "int": {
      const n = Number(raw);
      if (!Number.isInteger(n)) throw httpError(400, `${name} must be a whole number`);
      return n;
    }
    case "rate": {
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > 1) throw httpError(400, `${name} must be a fraction between 0 and 1`);
      return n;
    }
    case "date":
      if (!DATE_RE.test(raw) || isNaN(Date.parse(raw))) throw httpError(400, `${name} must be YYYY-MM-DD`);
      return raw;
    case "period":
      assertPeriod(raw);
      return raw;
    case "enum":
      if (!spec.values.includes(raw)) throw httpError(400, `${name} must be one of ${spec.values.join(", ")}`);
      return raw;
    default: {
      const s = String(raw).trim();
      try { spec.check?.(s); } catch (e) { throw httpError(400, e.message); }
      return s;
    }
  }
}

function clean(entity, body, { creating }) {
  const out = {};
  for (const [name, spec] of Object.entries(entity.fields)) {
    if (!creating && spec.createOnly) continue;
    const v = coerce(name, spec, body[name]);
    if (v === undefined) {
      if (creating && spec.required) throw httpError(400, `${name} is required`);
      continue;
    }
    out[name] = v;
  }
  return out;
}

// [first day, first day of the next month] as text, for "this month" filters on date columns.
const monthBounds = (period) => [period + "-01", shiftPeriod(period, 1) + "-01"];

const empCol = (kind) => (kind === "weekly" ? "manager_id" : "employee_id");

async function listEntries(db, kind, { period, employee_id, hub, from, to } = {}) {
  const e = ENTITIES[kind];
  if (!e) throw httpError(404, `Unknown entity ${kind}`);
  const where = [];
  const args = [];
  if (period && e.periodCol) {
    assertPeriod(period);
    if (e.dateCol) { where.push(`${e.dateCol} >= ? AND ${e.dateCol} < ?`); args.push(...monthBounds(period)); } // a range can use the index
    else { where.push(`${e.periodCol} = ?`); args.push(period); }
  }
  if (from && e.fields.date) { where.push("date >= ?"); args.push(from); }
  if (to && e.fields.date) { where.push("date <= ?"); args.push(to); }
  if (employee_id && kind !== "staff" && kind !== "hubs" && !e.byHub) { where.push(`${empCol(kind)} = ?`); args.push(employee_id); }
  if (hub) {
    if (kind === "staff" || e.byHub) where.push("hub = ?");
    else if (kind === "hubs") where.push("code = ?");
    else where.push(`${empCol(kind)} IN (SELECT employee_id FROM staff WHERE hub = ?)`);
    args.push(hub);
  }
  const order = kind === "hubs" ? "code" : e.byHub ? "hub, product" : kind === "staff" ? "role DESC, hub, employee_id" : e.fields.date ? "date, employee_id"
    : e.fields.week_start ? "week_start, manager_id" : "employee_id, id";
  return db.all(`SELECT * FROM ${e.table} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${order}`, ...args);
}

// A hub-scoped user (e.g. a hub manager) may only touch entries for staff of their own hub.
async function assertScope(db, kind, row, scopeHub) {
  if (!scopeHub) return;
  if (kind === "hubs") throw httpError(403, "Hub-restricted users cannot change master data");
  if (ENTITIES[kind].byHub) {
    if (row.hub !== scopeHub) throw httpError(403, `You can only enter data for hub ${scopeHub}`);
    return;
  }
  if (kind === "staff") {
    // A hub manager registers their own team: same hub, never another manager.
    if (row.hub !== scopeHub) throw httpError(403, `You can only manage staff of hub ${scopeHub}`);
    if (row.role === "manager" || MANAGER_LEVELS.has(row.staff_level)) throw httpError(403, "Hub users cannot add or change managers");
    return;
  }
  const hub = (await db.get("SELECT hub FROM staff WHERE employee_id = ?", row[empCol(kind)]))?.hub;
  if (hub !== scopeHub) throw httpError(403, `You can only enter data for hub ${scopeHub}`);
}

async function validateRefs(db, kind, row) {
  const staffRole = async (id) => (await db.get("SELECT role FROM staff WHERE employee_id = ?", id))?.role;
  const staffLevel = async (id) => (await db.get("SELECT staff_level FROM staff WHERE employee_id = ?", id))?.staff_level;
  if (kind === "staff" && row.manager_id && (await staffRole(row.manager_id)) !== "manager") {
    throw httpError(400, `manager_id ${row.manager_id} is not a manager`);
  }
  if (kind === "weekly" && row.manager_id && !holdsWeekly(await staffLevel(row.manager_id))) {
    throw httpError(400, `${row.manager_id} is not a manager`);
  }
  if (kind === "daily" && row.employee_id && !sellsDaily(await staffLevel(row.employee_id))) {
    throw httpError(400, `${row.employee_id} does not sell, so has no daily sheet`);
  }
  if (kind === "stock" && row.employee_id && (await staffRole(row.employee_id)) !== "guy") {
    throw httpError(400, `${row.employee_id} is not a distributor or supervisor`);
  }
  if (kind === "allowances" && row.employee_id && !(await staffRole(row.employee_id))) {
    throw httpError(400, `Unknown employee ${row.employee_id}`);
  }
}

// Chain of command. Payroll only knows two roles (guy, manager); staff_level adds the rungs between them.
// Manager, promoting manager and coacher are all payroll "managers" (a fixed salary plus a share of sales). Only a manager holds a weekly account.
// Distributor and supervisor are the same level (they differ only in target and rates); a manager sits above them, a promoting manager above
// a manager and a coacher above all (one per branch). Everyone must report to someone of a higher rank.
const LEVEL_RANK = { distributor: 0, supervisor: 0, manager: 1, promoting_manager: 2, coacher: 3 };
const LEVEL_NAME = { distributor: "Distributor", supervisor: "Supervisor", manager: "Manager",
  promoting_manager: "Promoting manager", coacher: "Coacher" };
const MANAGER_LEVELS = new Set(["manager", "promoting_manager", "coacher"]);
const roleOf = (level) => (MANAGER_LEVELS.has(level) ? "manager" : "guy");

// Keeps role, staff_level, upline_id and manager_id consistent. `row` holds the changes, `existing` the stored record.
async function applyChain(db, row, existing = {}, id) {
  const m = { ...existing, ...row };
  if (!m.role && !m.staff_level) throw httpError(400, "staff_level (position) is required");
  if (row.staff_level) row.role = m.role = roleOf(row.staff_level);
  else if (row.role && row.role !== existing.role) row.staff_level = m.staff_level = row.role === "manager" ? "manager" : "distributor";
  else if (!m.staff_level) row.staff_level = m.staff_level = m.role === "manager" ? "manager" : "distributor";
  // Changing someone's position must keep the people who report to them valid: everyone under them still has to be below them in the chain.
  if (id && existing.staff_level && row.staff_level && row.staff_level !== existing.staff_level) {
    for (const r of await db.all("SELECT name, staff_level FROM staff WHERE upline_id = ? AND status = 'active'", id)) {
      const ok = LEVEL_RANK[r.staff_level] < LEVEL_RANK[m.staff_level] || (r.staff_level === "promoting_manager" && m.staff_level === "promoting_manager");
      if (!ok) throw httpError(400, `${r.name} (${LEVEL_NAME[r.staff_level].toLowerCase()}) is in ${existing.name || "this person"}'s team, and would then no longer be below them. Move ${r.name} first`);
    }
  }
  // The old Coacher position carries the tag automatically (as the migration does for existing records).
  // A second one added while the hub's coacher is still there (a handover) stays untagged; the tag moves when the first leaves.
  if (m.staff_level === "coacher" && !m.is_coacher && !(await db.get("SELECT 1 AS x FROM staff WHERE is_coacher AND status = 'active' AND hub = ? AND employee_id <> ?", m.hub, String(id || "")))) row.is_coacher = m.is_coacher = true;
  // The coacher tag: only on a manager or promoting manager, and one active coacher per hub.
  if (m.is_coacher) {
    if (!MANAGER_LEVELS.has(m.staff_level)) throw httpError(400, "Only a manager or a promoting manager can be the coacher of a hub");
    if ((m.status || "active") === "active") {
      const other = await db.get("SELECT employee_id, name FROM staff WHERE is_coacher AND status = 'active' AND hub = ? AND employee_id <> ?", m.hub, String(id || ""));
      if (other) throw httpError(400, `This hub already has a coacher (${other.name}). Take the coacher tag off ${other.name} first`);
    }
  }
  if (m.upline_id) {
    if (m.upline_id === id) throw httpError(400, "A person cannot be in their own team");
    const up = await db.get("SELECT staff_level, name FROM staff WHERE employee_id = ?", m.upline_id);
    if (!up) throw httpError(400, `Unknown upline ${m.upline_id}`);
    // Promoting managers are a ladder: one can sit under another. Every other position reports to someone strictly more senior.
    // Sellers may report straight to a promoting manager (his own team); the promoting manager's share is worked out on his managers' groups.
    const ladder = m.staff_level === "promoting_manager" && up.staff_level === "promoting_manager";
    if (!ladder && LEVEL_RANK[up.staff_level] <= LEVEL_RANK[m.staff_level]) {
      // A manager gets a manager under them by being promoted first: the promoting manager position is given when a manager comes under him.
      const hint = m.staff_level === "manager" && up.staff_level === "manager" ? `. If ${up.name} now has a manager under them, make ${up.name} a promoting manager first, then add this manager under them` : "";
      throw httpError(400, `A ${LEVEL_NAME[m.staff_level].toLowerCase()} must be in the team of someone more senior, not a ${LEVEL_NAME[up.staff_level].toLowerCase()}${hint}`);
    }
    // Nobody can end up above themselves: walk up from the chosen boss and make sure this person is not on the way.
    if (id) {
      let cur = m.upline_id;
      for (let i = 0; cur && i < 20; i++) {
        if (cur === id) throw httpError(400, "That would put this person above themselves in the chain");
        cur = (await db.get("SELECT upline_id FROM staff WHERE employee_id = ?", cur))?.upline_id;
      }
    }
    // The nearest manager above this person is their payroll manager, unless one was set explicitly.
    if (m.role === "guy" && row.manager_id === undefined && row.upline_id !== undefined) {
      let cur = m.upline_id;
      for (let i = 0; cur && i < 10; i++) {
        const s = await db.get("SELECT role, staff_level, upline_id FROM staff WHERE employee_id = ?", cur);
        // Only a manager holds a weekly account; the sellers below belong to the nearest manager above them.
        if (s?.staff_level === "manager" || s?.staff_level === "promoting_manager") { row.manager_id = cur; break; } // a promoting manager is also a manager of his own sellers
        cur = s?.upline_id;
      }
    }
  }
}

// Map Postgres error codes to friendly HTTP errors.
function sqlError(err) {
  if (err.status) return err;
  const code = err.code;
  const m = String(err.message);
  if (code === "23505") return httpError(409, "That record already exists — edit it instead");
  if (code === "23503") return httpError(400, "Unknown employee, manager or hub");
  if (code === "23514") return httpError(400, "Value failed validation: " + m);
  if (/finalized/.test(m)) return httpError(409, m.replace(/^.*?(Pay period)/, "$1"));
  return err;
}

const insertSql = (table, cols) => `INSERT INTO ${table} (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")})`;

// A new weekly row with no profit % gets the commission rule: high rate at or above the threshold, else the low rate.
const blank = (v) => v === undefined || v === null || v === "";
// The target is the manager's own weekly target (cents), with the Settings figure as the fallback.
function weeklyDefaults(raw, settings, targetCents) {
  const business = Number(raw.business_total);
  if (!blank(raw.profit_percent) || blank(raw.business_total) || !Number.isFinite(business)) return raw;
  return { ...raw, profit_percent: engine.managerCommissionRate(Math.round(business * 100), settings, targetCents) };
}
// Daily sheets are kept for everyone who sells: distributors, supervisors and managers.
const sellsDaily = (level) => ["distributor", "supervisor", "manager", "promoting_manager"].includes(level);
const holdsWeekly = (level) => level === "manager" || level === "promoting_manager"; // the weekly account: a manager, and a promoting manager (also a manager)

async function createEntry(db, kind, body, user, scopeHub) {
  const e = ENTITIES[kind];
  if (!e) throw httpError(404, `Unknown entity ${kind}`);
  if (kind === "weekly") body = weeklyDefaults(body, await getSettings(db), (await db.get("SELECT target FROM staff WHERE employee_id = ?", body.manager_id))?.target);
  const row = clean(e, body, { creating: true });
  if (kind === "daily" && (row.personal_minus === undefined || row.personal_minus === null)) { // a new day takes the person's standing daily deduction
    const dm = Number((await db.get("SELECT daily_minus FROM staff WHERE employee_id = ?", row.employee_id))?.daily_minus) || 0;
    if (dm > 0) row.personal_minus = dm;
  }
  if (kind === "staff") await applyChain(db, row, {}, row.employee_id);
  await validateRefs(db, kind, row);
  await assertScope(db, kind, row, scopeHub);
  row.created_by = user;
  if (kind === "staff") row.bank_account_verified = row.bank_account_no ?? null; // initial on-file account
  const cols = Object.keys(row);
  let made;
  try {
    made = await withUser(db, user, async (t) =>
      t.get(`${insertSql(e.table, cols)} RETURNING *`, ...cols.map((c) => row[c])));
  } catch (err) { throw sqlError(err); }
  if (kind === "staff") await syncLogin(db, made, user);
  return made;
}

// A manager's or coacher's login follows the person: the coacher tag makes it a hub-head login, taking the tag off makes it a manager login
// again, and moving the person to another hub moves the login with them.
async function syncLogin(db, s, user) {
  if (!s) return;
  const u = await db.get("SELECT username, role, hub FROM users WHERE employee_id = ?", s.employee_id);
  if (!u || !["coacher", "manager"].includes(u.role)) return;
  const want = s.is_coacher || s.staff_level === "coacher" ? "coacher" : MANAGER_LEVELS.has(s.staff_level) ? "manager" : u.role;
  if (want === u.role && u.hub === s.hub) return;
  await withUser(db, user, (t) => t.run(`UPDATE users SET role = ?, hub = ?, updated_by = ?, updated_at = ${NOW} WHERE username = ?`, want, s.hub, user, u.username));
}

async function updateEntry(db, kind, key, body, user, scopeHub) {
  const e = ENTITIES[kind];
  if (!e) throw httpError(404, `Unknown entity ${kind}`);
  const existing = await db.get(`SELECT * FROM ${e.table} WHERE ${e.key}::text = ?`, String(key));
  if (!existing) throw httpError(404, "Not found");
  const row = clean(e, body, { creating: false });
  if (kind === "staff") await applyChain(db, row, existing, String(key));
  await validateRefs(db, kind, { ...existing, ...row });
  await assertScope(db, kind, existing, scopeHub);
  await assertScope(db, kind, { ...existing, ...row }, scopeHub);
  const cols = Object.keys(row).filter((c) => row[c] !== existing[c]);
  if (!cols.length) return existing;
  let saved;
  try {
    saved = await withUser(db, user, async (t) =>
      t.get(`UPDATE ${e.table} SET ${cols.map((c) => `${c} = ?`).join(", ")}, updated_by = ?, updated_at = ${NOW} WHERE ${e.key}::text = ? RETURNING *`,
        ...cols.map((c) => row[c]), user, String(key)));
  } catch (err) { throw sqlError(err); }
  if (kind === "staff") await syncLogin(db, saved, user);
  return saved;
}

async function deleteEntry(db, kind, key, user, scopeHub) {
  const e = ENTITIES[kind];
  if (!e) throw httpError(404, `Unknown entity ${kind}`);
  if (kind === "staff" || kind === "hubs") throw httpError(400, "Master records cannot be deleted; set status to inactive");
  const existing = await db.get(`SELECT * FROM ${e.table} WHERE ${e.key}::text = ?`, String(key));
  if (!existing) throw httpError(404, "Not found");
  await assertScope(db, kind, existing, scopeHub);
  try {
    return await withUser(db, user, async (t) => {
      const r = await t.run(`DELETE FROM ${e.table} WHERE ${e.key}::text = ?`, String(key));
      if (!r.rowCount) throw httpError(404, "Not found");
      return { deleted: true };
    });
  } catch (err) { throw sqlError(err); }
}

// ---------------------------------------------------------------- bulk grid entry

const NATURAL_KEYS = { daily: ["date", "employee_id"], weekly: ["week_start", "manager_id"], stock: ["period", "employee_id", "product"],
  hubstock: ["period", "hub", "product"] };

// Save a whole grid (e.g. one hub's daily sheet) in a single all-or-nothing transaction.
// Rows are matched on their natural key: existing rows are updated (audited), new ones inserted,
// rows with _delete: true are removed.
async function bulkUpsert(db, kind, rows, user, scopeHub) {
  const e = ENTITIES[kind];
  const keys = NATURAL_KEYS[kind];
  if (!keys) throw httpError(400, `Bulk entry is not supported for ${kind}`);
  if (!Array.isArray(rows) || !rows.length) throw httpError(400, "No rows to save");
  if (rows.length > 3000) throw httpError(400, "Too many rows in one save (max 3000)");

  // Validate everything up front, with staff looked up once.
  const staff = new Map((await db.all("SELECT employee_id, role, hub, staff_level, target, daily_minus FROM staff")).map((s) => [s.employee_id, s]));
  const okStaff = (s) => !!s && (kind === "weekly" ? holdsWeekly(s.staff_level) : kind === "daily" ? sellsDaily(s.staff_level) : s.role === "guy");
  const wrongStaff = kind === "weekly" ? "a manager" : kind === "daily" ? "someone who sells" : "a distributor or supervisor";
  const settings = kind === "weekly" ? await getSettings(db) : null;
  const rowHub = (r) => (e.byHub ? r.hub : staff.get(r[empCol(kind)])?.hub);
  const prepared = [];
  const errors = [];
  rows.forEach((raw, i) => {
    try {
      if (raw._delete) {
        prepared.push({ del: true, key: keys.map((k) => coerce(k, { ...e.fields[k], required: true }, raw[k])) });
        return;
      }
      const row = clean(e, settings ? weeklyDefaults(raw, settings, staff.get(raw.manager_id)?.target) : raw, { creating: true });
      const s = staff.get(row[empCol(kind)]);
      if (!e.byHub && !okStaff(s)) throw httpError(400, `${row[empCol(kind)]} is not ${wrongStaff}`);
      if (scopeHub && rowHub(row) !== scopeHub) throw httpError(403, `You can only enter data for hub ${scopeHub}`);
      prepared.push({ row, key: keys.map((k) => row[k]) });
    } catch (err) {
      errors.push(`Row ${i + 1}${raw[keys[1]] ? ` (${raw[keys[1]]})` : ""}: ${err.message}`);
    }
  });
  if (errors.length) throw httpError(400, errors.slice(0, 8).join(" · ") + (errors.length > 8 ? ` · and ${errors.length - 8} more` : ""));

  const counts = { created: 0, updated: 0, unchanged: 0, deleted: 0 };
  try {
    await withUser(db, user, async (t) => {
      // One read of everything these rows touch (the key columns are all text), instead of one read per row.
      const distinct = (i) => [...new Set(prepared.map((p) => p.key[i]))];
      const found = await t.all(`SELECT * FROM ${e.table} WHERE ${keys.map((k) => `${k} = ANY(?::text[])`).join(" AND ")}`, ...keys.map((_, i) => distinct(i)));
      const idOf = (r) => keys.map((k) => r[k]).join("\u0001");
      const existingBy = new Map(found.map((r) => [idOf(r), r]));
      // Work out what each row needs, in memory. If the same key appears twice the last one wins.
      const plan = new Map();
      for (const p of prepared) {
        const k = p.key.join("\u0001");
        const existing = existingBy.get(k);
        if (p.del) {
          if (!existing) { plan.delete(k); continue; }
          if (scopeHub && rowHub(existing) !== scopeHub) throw httpError(403, `You can only enter data for hub ${scopeHub}`);
          plan.set(k, { del: existing.id });
        } else if (existing) {
          const cols = Object.keys(p.row).filter((c) => !keys.includes(c) && p.row[c] !== existing[c]);
          plan.set(k, cols.length ? { update: existing.id, cols, row: p.row } : { same: true });
        } else {
          // a new day with no personal minus given takes the person's standing daily deduction
          const dm = kind === "daily" && p.row.personal_minus === undefined ? Number(staff.get(p.row.employee_id)?.daily_minus) || 0 : 0;
          plan.set(k, { insert: { ...p.row, ...(dm > 0 ? { personal_minus: dm } : {}), created_by: user } });
        }
      }
      const items = [...plan.values()];
      const CHUNK = 200;
      const chunks = (a) => Array.from({ length: Math.ceil(a.length / CHUNK) }, (_, i) => a.slice(i * CHUNK, (i + 1) * CHUNK));
      const group = (list, sig) => list.reduce((m, x) => (m.get(sig(x)) || m.set(sig(x), []).get(sig(x))).push(x) && m, new Map());
      const cast = (c) => ({ money: "bigint", int: "bigint", rate: "double precision" }[e.fields[c]?.type] || "text");

      counts.unchanged += items.filter((x) => x.same).length;
      const dels = items.filter((x) => x.del).map((x) => x.del);
      for (const ids of chunks(dels)) await t.run(`DELETE FROM ${e.table} WHERE id = ANY(?::bigint[])`, ids);
      counts.deleted += dels.length;
      // Changed rows are written together, one statement per set of changed columns (usually one).
      for (const [sig, list] of group(items.filter((x) => x.update), (x) => x.cols.join(","))) {
        const cols = sig.split(",");
        for (const part of chunks(list)) {
          await t.run(`UPDATE ${e.table} AS t SET ${cols.map((c) => `${c} = v.${c}`).join(", ")}, updated_by = ?, updated_at = ${NOW}
            FROM (VALUES ${part.map(() => `(?::bigint, ${cols.map((c) => `?::${cast(c)}`).join(", ")})`).join(", ")}) AS v(id, ${cols.join(", ")}) WHERE t.id = v.id`,
            user, ...part.flatMap((x) => [x.update, ...cols.map((c) => x.row[c])]));
        }
        counts.updated += list.length;
      }
      for (const [sig, list] of group(items.filter((x) => x.insert), (x) => Object.keys(x.insert).join(","))) {
        const cols = sig.split(",");
        for (const part of chunks(list)) {
          await t.run(`INSERT INTO ${e.table} (${cols.join(",")}) VALUES ${part.map(() => `(${cols.map(() => "?").join(",")})`).join(", ")}`,
            ...part.flatMap((x) => cols.map((c) => x.insert[c])));
        }
        counts.created += list.length;
      }
    });
  } catch (err) { throw sqlError(err); }
  return counts;
}

// ---------------------------------------------------------------- payroll run

// Fingerprint of everything a reviewer signs off on: the figures, their itemisation and the payee account.
function hashResult(r, staff) {
  return crypto.createHash("sha256").update(JSON.stringify([
    r.opening_balance, r.gross_earnings, r.total_deductions, r.net_pay, r.disbursed_amount, r.closing_balance,
    r.detail, staff.bank_account_no,
  ])).digest("hex");
}

const groupBy = (rows, key) => rows.reduce((m, r) => (m.get(r[key]) || m.set(r[key], []).get(r[key])).push(r) && m, new Map());

// A manager's weeks, worked out from the daily sheets: each Monday that falls in the month starts a week of the manager's own sales plus his
// team's. Rent, hub fee and security come from Settings. A week row someone saved earlier (older data) is used as it is.
const isoAdd = (iso, n) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
function mondaysIn(period) {
  const [y, m] = period.split("-").map(Number), out = [];
  for (let d = new Date(Date.UTC(y, m - 1, 1)); d.getUTCMonth() === m - 1; d.setUTCDate(d.getUTCDate() + 1)) if (d.getUTCDay() === 1) out.push(d.toISOString().slice(0, 10));
  return out;
}
// `draws` are the cash this manager took from the hub's cash (the cash book's "cash taken by a manager"). What was taken in a week is deducted from
// the manager's pay for that week, as "money drawn for personal use".
function managerWeeks(period, settings, manager, dailyRows, saved, draws = []) {
  const savedBy = new Map(saved.map((w) => [String(w.week_start).slice(0, 10), w]));
  const out = [];
  for (const ws of mondaysIn(period)) {
    const we = isoAdd(ws, 6);
    const taken = draws.reduce((t, d) => (d.date >= ws && d.date <= we ? t + Number(d.amount) : t), 0);
    if (savedBy.has(ws)) { const w = savedBy.get(ws); out.push({ ...w, personal_draw: Number(w.personal_draw || 0) + taken }); continue; }
    const business = dailyRows.reduce((t, r) => (r.date >= ws && r.date <= we ? t + Number(r.business_amount) : t), 0);
    if (!business) { // no sales that week, but cash the manager took still comes off their pay
      if (taken) out.push({ week_start: ws, week_end: we, business_total: 0, profit_percent: engine.managerCommissionRate(0, settings, manager.target), rent: 0, hub_fee: 0, security_cost: 0, personal_draw: taken });
      continue;
    }
    out.push({
      week_start: ws, week_end: we, business_total: business,
      profit_percent: engine.managerCommissionRate(business, settings, manager.target),
      rent: Number(settings.manager_rent_default) || 0, hub_fee: Number(settings.manager_hub_fee_default) || 0,
      security_cost: Math.round(business * (Number(settings.manager_security_rate) || 0)), personal_draw: taken,
    });
  }
  return out;
}

// The cash managers took in the weeks of a month (the weeks can run into the next month), grouped by manager.
async function managerDraws(db, period) {
  const mondays = mondaysIn(period);
  if (!mondays.length) return new Map();
  const rows = await db.all("SELECT employee_id, date, amount FROM cash_book_entries WHERE kind = 'draw' AND date >= ? AND date < ?", mondays[0], isoAdd(mondays[mondays.length - 1], 7));
  return groupBy(rows, "employee_id");
}

// Read-only weekly view for the office: every manager's weeks worked out from the daily sheets (nothing is entered here).
async function weeklyView(db, period, hub) {
  assertPeriod(period);
  const settings = await getSettings(db);
  const staff = await db.all("SELECT * FROM staff ORDER BY employee_id");
  const mondays = mondaysIn(period);
  const [from] = monthBounds(period);
  const end = mondays.length ? isoAdd(mondays[mondays.length - 1], 7) : from;
  const dailyAll = mondays.length ? await db.all("SELECT * FROM daily_log WHERE date >= ? AND date < ?", mondays[0], end) : [];
  const saved = await db.all("SELECT * FROM weekly_log WHERE week_start >= ? AND week_start < ?", ...monthBounds(period));
  const dBy = groupBy(dailyAll, "employee_id"), sBy = groupBy(saved, "manager_id"), drawBy = await managerDraws(db, period);
  return staff.filter((m) => holdsWeekly(m.staff_level) && m.status === "active" && (!hub || m.hub === hub)).map((m) => {
    const rows = [m, ...staff.filter((s) => s.manager_id === m.employee_id)].flatMap((x) => dBy.get(x.employee_id) || []);
    const weeks = managerWeeks(period, settings, m, rows, sBy.get(m.employee_id) || [], drawBy.get(m.employee_id) || []);
    // A manager whose month of sales (own + team's) is below the retaining limit pays no rent that month: the same rule as the payroll run.
    const [mFrom, mTo] = monthBounds(period);
    const monthSales = [m, ...staff.filter((s) => s.manager_id === m.employee_id)].flatMap((x) => dBy.get(x.employee_id) || [])
      .reduce((t, r) => (r.date >= mFrom && r.date < mTo ? t + Number(r.business_amount) : t), 0);
    const limit = Number(settings.manager_retain_threshold) || 0;
    const retaining = limit > 0 && monthSales < limit;
    return { manager_id: m.employee_id, name: m.name, hub: m.hub, target: Number(m.target) || Number(settings.manager_commission_threshold), retaining, month_sales: monthSales,
      weeks: weeks.map((w) => {
        const rent = retaining ? 0 : Number(w.rent || 0);
        return { ...w, rent, week_start: String(w.week_start).slice(0, 10), weekly_balance: Math.round(Number(w.business_total) * Number(w.profit_percent)) - rent - ["hub_fee", "security_cost", "personal_draw"].reduce((t, k) => t + Number(w[k] || 0), 0) };
      }) };
  });
}

// Recalculates every summary for the period from source entries. Safe to run repeatedly.
async function runPeriod(db, period, user) {
  assertPeriod(period);
  return withUser(db, user, async (t) => {
    if (await isFinalized(t, period)) throw httpError(409, `Period ${period} is finalized`);
    const settings = await getSettings(t);

    // Load the whole period in a handful of queries (cheap over a network connection to Neon).
    const [from, to] = monthBounds(period);
    const dailyAll = await t.all("SELECT * FROM daily_log WHERE date >= ? AND date < ? ORDER BY date", from, to);
    const stockAll = await t.all("SELECT * FROM stock_recon WHERE period = ? ORDER BY product", period);
    const allowAll = await t.all("SELECT * FROM allowances WHERE period = ? ORDER BY id", period);
    const weeklyAll = await t.all("SELECT * FROM weekly_log WHERE week_start >= ? AND week_start < ? ORDER BY week_start", from, to);
    const lastMonday = mondaysIn(period).pop();
    const spill = lastMonday && isoAdd(lastMonday, 7) > to ? await t.all("SELECT * FROM daily_log WHERE date >= ? AND date < ?", to, isoAdd(lastMonday, 7)) : []; // the last week runs into next month
    const weekDaily = groupBy([...dailyAll, ...spill], "employee_id");
    const daily = groupBy(dailyAll, "employee_id"), stock = groupBy(stockAll, "employee_id");
    const allow = groupBy(allowAll, "employee_id"), weekly = groupBy(weeklyAll, "manager_id"), drawBy = await managerDraws(t, period);
    // Latest earlier summary per employee (opening balance + previous net pay) and security held so far.
    const prevRows = await t.all(`SELECT DISTINCT ON (employee_id) employee_id, period, closing_balance, net_pay FROM pay_period_summary
      WHERE period < ? ORDER BY employee_id, period DESC`, period);
    const prevBy = new Map(prevRows.map((r) => [r.employee_id, r]));
    const heldRows = await t.all(`SELECT employee_id, COALESCE(SUM(security_held), 0) AS held
      FROM pay_period_summary WHERE period < ? GROUP BY employee_id`, period);
    const heldBy = new Map(heldRows.map((r) => [r.employee_id, Number(r.held)]));
    const loanPlan = await loans.plan(t, period); // instalments due this month, from earlier months' repayments

    const active = new Set([...daily.keys(), ...stock.keys(), ...allow.keys(), ...weekly.keys()]);
    const staff = (await t.all("SELECT * FROM staff ORDER BY role DESC, employee_id"))
      .filter((s) => s.status === "active" || active.has(s.employee_id));

    // Sales by person for the month, and the reporting tree, for the managers' and seniors' shares of sales.
    const salesOf = (id) => (daily.get(id) || []).reduce((t, r) => t + Number(r.business_amount), 0);
    const kids = groupBy(staff, "upline_id");
    const belowSales = (id, depth = 0) => (kids.get(id) || []).reduce((t, k) => t + salesOf(k.employee_id) + (depth < 8 ? belowSales(k.employee_id, depth + 1) : 0), 0);
    // A promoting manager earns the senior share on the groups of the managers directly under them: each manager's own sales plus everyone
    // under that manager. A promoting manager under another is paid by the same rule on their own managers, so nobody is paid twice on a group.
    const groupSales = (id) => salesOf(id) + belowSales(id);
    const managersGroups = (id) => (kids.get(id) || []).filter((k) => k.staff_level === "manager").reduce((t, k) => t + groupSales(k.employee_id), 0);
    const rules = { ownRate: Number(settings.manager_own_sales_rate), retainThreshold: Number(settings.manager_retain_threshold), retainRate: Number(settings.manager_retain_rate) };

    const results = new Map();
    const guys = staff.filter((s) => s.role === "guy");
    const managers = staff.filter((s) => s.role === "manager");
    const errors = [];
    for (const s of guys) {
      const prev = prevBy.get(s.employee_id);
      try {
        results.set(s.employee_id, {
          staff: s, prev,
          result: engine.computeGuy({
            staff: s,
            daily: daily.get(s.employee_id) || [],
            stock: stock.get(s.employee_id) || [],
            allowances: allow.get(s.employee_id) || [],
            openingBalance: prev ? prev.closing_balance : Number(s.opening_balance) || 0, // go-live balance until a first month exists
            securityHeldToDate: heldBy.get(s.employee_id) || 0,
            loans: loanPlan.get(s.employee_id) || [],
          }),
        });
      } catch (err) { errors.push(`${s.employee_id}: ${err.message}`); }
    }
    for (const m of managers) {
      const prev = prevBy.get(m.employee_id);
      const openingBalance = prev ? prev.closing_balance : Number(m.opening_balance) || 0;
      if (m.staff_level === "coacher") {
        // The old Coacher position: basic salary plus a share of the sales of everyone below.
        results.set(m.employee_id, { staff: m, prev, result: engine.computeSenior({ staff: m, belowSales: belowSales(m.employee_id), rate: Number(settings.senior_commission_rate), openingBalance }) });
        continue;
      }
      // A manager, and a promoting manager: a promoting manager is also a manager of his own team (and sells sometimes), so he is paid exactly like
      // a manager on that team; on top of that he earns the senior share on the groups of the managers directly under him.
      const promoting = m.staff_level === "promoting_manager";
      const sellers = guys.filter((g) => g.manager_id === m.employee_id && results.has(g.employee_id));
      const team = sellers.map((g) => ({ employee_id: g.employee_id, name: g.name, ...results.get(g.employee_id).result.detail.manager_extra }))
        .filter((t) => t.over_target || t.food);
      results.set(m.employee_id, {
        staff: m, prev,
        result: engine.computeManager({
          staff: m, weekly: managerWeeks(period, settings, m, [m, ...sellers].flatMap((x) => weekDaily.get(x.employee_id) || []), weekly.get(m.employee_id) || [], drawBy.get(m.employee_id) || []), team, openingBalance,
          companyReturnRate: 0, // a manager returns no share to the company; only the coacher hands cash to the owner
          teamSales: sellers.reduce((t, g) => t + salesOf(g.employee_id), 0), ownSales: salesOf(m.employee_id), rules,
          seniorShare: promoting ? { base: managersGroups(m.employee_id), rate: Number(settings.senior_commission_rate) } : null,
        }),
      });
    }
    if (errors.length) throw httpError(400, "Cannot calculate: " + errors.join("; "));

    const existingBy = new Map((await t.all(`SELECT employee_id, status, result_hash, flags, reviewed_by, reviewed_at, review_note
      FROM pay_period_summary WHERE period = ?`, period)).map((r) => [r.employee_id, r]));
    const counts = { auto_approved: 0, pending_review: 0, approved: 0, rejected: 0 };
    const saves = [];
    for (const [id, { staff: s, prev, result }] of results) {
      const flags = engine.evaluateFlags(result, { staff: s, previous: prev, settings });
      const hash = hashResult(result, s);
      const existing = existingBy.get(id);
      // A reviewer's decision survives a re-run only if the figures are unchanged and no new kind of
      // flag appeared (flags can disappear, e.g. approving a bank change verifies the account).
      const reviewedCodes = new Set(existing ? JSON.parse(existing.flags).map((f) => f.code) : []);
      const keep = existing && existing.result_hash === hash && existing.status === "approved"
        && flags.every((f) => reviewedCodes.has(f.code));
      // Nothing waits for approval: a flagged line is processed like any other, and its flags stay on the row as notes to look at.
      const status = keep ? existing.status : "auto_approved";
      counts[status]++;
      saves.push([id, period, result.role, result.opening_balance, result.gross_earnings, result.total_deductions,
        result.net_pay, result.disbursed_amount, result.closing_balance, JSON.stringify(result.detail), JSON.stringify(flags),
        hash, status, s.bank_name, s.bank_code, s.branch_code, s.bank_account_no,
        keep ? existing.reviewed_by : null, keep ? existing.reviewed_at : null, keep ? existing.review_note : null,
        Number(result.detail.security_deducted) || 0]);
    }
    // Everyone's result goes in with a few statements (200 people each), not one statement per person.
    for (let i = 0; i < saves.length; i += 200) {
      const part = saves.slice(i, i + 200);
      await t.run(`
        INSERT INTO pay_period_summary (employee_id, period, role, opening_balance, gross_earnings, total_deductions, net_pay,
          disbursed_amount, closing_balance, detail, flags, result_hash, status, bank_name, bank_code, branch_code, bank_account_no,
          computed_at, reviewed_by, reviewed_at, review_note, security_held)
        VALUES ${part.map(() => `(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, ${NOW},?,?,?,?)`).join(", ")}
        ON CONFLICT (employee_id, period) DO UPDATE SET
          role=excluded.role, opening_balance=excluded.opening_balance, gross_earnings=excluded.gross_earnings,
          total_deductions=excluded.total_deductions, net_pay=excluded.net_pay, disbursed_amount=excluded.disbursed_amount,
          closing_balance=excluded.closing_balance, detail=excluded.detail, flags=excluded.flags, result_hash=excluded.result_hash,
          status=excluded.status, bank_name=excluded.bank_name, bank_code=excluded.bank_code, branch_code=excluded.branch_code,
          bank_account_no=excluded.bank_account_no, computed_at=excluded.computed_at, reviewed_by=excluded.reviewed_by,
          reviewed_at=excluded.reviewed_at, review_note=excluded.review_note, security_held=excluded.security_held`, ...part.flat());
    }
    await loans.saveRepayments(t, period, new Map([...results].map(([id, r]) => [id, r.result])));
    const ids = [...results.keys()];
    await t.run(`DELETE FROM pay_period_summary WHERE period = ? AND NOT (employee_id = ANY(?::text[]))`, period, ids);
    await t.run(`INSERT INTO periods (period, last_run_by, last_run_at) VALUES (?, ?, ${NOW})
      ON CONFLICT (period) DO UPDATE SET last_run_by = excluded.last_run_by, last_run_at = excluded.last_run_at`, period, user);
    return { period, employees: results.size, ...counts };
  }, { lockKey: "period:" + period });
}

// detail: false leaves out each person's full working (the big part), for lists that only show the figures.
async function getPeriod(db, period, { detail = true } = {}) {
  assertPeriod(period);
  const info = (await db.get("SELECT * FROM periods WHERE period = ?", period)) || { period, status: "open" };
  const cols = detail ? "p.*" : `p.employee_id, p.period, p.role, p.opening_balance, p.gross_earnings, p.total_deductions, p.net_pay, p.disbursed_amount,
    p.closing_balance, p.flags, p.status, p.bank_name, p.bank_code, p.branch_code, p.bank_account_no, p.computed_at, p.reviewed_by, p.reviewed_at, p.review_note`;
  const rows = (await db.all(`
    SELECT ${cols}, s.name, s.hub, s.manager_id, s.staff_level FROM pay_period_summary p JOIN staff s USING (employee_id)
    WHERE p.period = ? ORDER BY p.role DESC, s.hub, p.employee_id`, period))
    .map((r) => ({ ...r, ...(detail ? { detail: JSON.parse(r.detail) } : {}), flags: JSON.parse(r.flags) }));
  // What has been paid against each salary (see payments.js): paid so far and pending / part / paid.
  const paid = new Map((await db.all("SELECT employee_id, SUM(amount) AS n FROM salary_payments WHERE period = ? GROUP BY employee_id", period)).map((r) => [r.employee_id, Number(r.n)]));
  for (const r of rows) { r.paid = paid.get(r.employee_id) || 0; r.pay_status = payStatus(Number(r.disbursed_amount), r.paid); }
  return { ...info, rows };
}

// pending: nothing paid yet. part: something paid, some still to pay. paid: all paid. none: no salary to pay this month.
const payStatus = (salary, paid) => (salary <= 0 ? "none" : paid >= salary ? "paid" : paid > 0 ? "part" : "pending");

// One person's row with the full working, for the breakdown drawer.
async function getPeriodRow(db, period, employeeId, scopeHub) {
  assertPeriod(period);
  const r = await db.get(`SELECT p.*, s.name, s.hub, s.manager_id, s.staff_level FROM pay_period_summary p JOIN staff s USING (employee_id)
    WHERE p.period = ? AND p.employee_id = ?`, period, employeeId);
  if (!r || (scopeHub && r.hub !== scopeHub)) throw httpError(404, "No payroll row for that person");
  const paid = Number((await db.get("SELECT COALESCE(SUM(amount), 0) AS n FROM salary_payments WHERE period = ? AND employee_id = ?", period, employeeId)).n);
  return { ...r, detail: JSON.parse(r.detail), flags: JSON.parse(r.flags), paid, pay_status: payStatus(Number(r.disbursed_amount), paid) };
}

async function review(db, period, employeeId, user, decision, note) {
  assertPeriod(period);
  if (decision === "rejected" && !String(note || "").trim()) throw httpError(400, "A note is required when rejecting");
  return withUser(db, user, async (t) => {
    if (await isFinalized(t, period)) throw httpError(409, `Period ${period} is finalized`);
    const row = await t.get("SELECT * FROM pay_period_summary WHERE employee_id = ? AND period = ?", employeeId, period);
    if (!row) throw httpError(404, "No summary for that employee — run the period first");
    if (row.status === "auto_approved") throw httpError(409, "Entry has no flags and was auto-approved");
    const flags = JSON.parse(row.flags);
    // Approving a bank-account flag is what confirms the new account as the one on file.
    if (decision === "approved" && flags.some((f) => f.code === "BANK_ACCOUNT_CHANGED")) {
      // Four-eyes rule: whoever changed the account cannot be the one who confirms it.
      const changers = (await t.all(`SELECT changed_by FROM audit_log WHERE table_name = 'staff' AND row_key = ? AND action = 'update'
        AND (old_value::jsonb->>'bank_account_no') IS DISTINCT FROM (new_value::jsonb->>'bank_account_no')`, employeeId))
        .map((r) => r.changed_by.toLowerCase());
      const creator = (await t.get("SELECT created_by FROM staff WHERE employee_id = ?", employeeId))?.created_by;
      if (changers.includes(user.toLowerCase()) || (!changers.length && creator?.toLowerCase() === user.toLowerCase())) {
        throw httpError(403, "You entered this bank account yourself — another user must approve it");
      }
      await t.run(`UPDATE staff SET bank_account_verified = ?, updated_by = ?, updated_at = ${NOW} WHERE employee_id = ?`,
        row.bank_account_no, user, employeeId);
    }
    await t.run(`UPDATE pay_period_summary SET status = ?, reviewed_by = ?, reviewed_at = ${NOW}, review_note = ?
      WHERE employee_id = ? AND period = ?`, decision, user, note || null, employeeId, period);
    await t.run(`INSERT INTO audit_log (table_name, row_key, action, changed_by, old_value, new_value) VALUES ('pay_period_summary', ?, ?, ?, ?, ?)`,
      `${employeeId}@${period}`, decision === "approved" ? "approve" : "reject", user,
      JSON.stringify({ status: row.status, flags }), JSON.stringify({ status: decision, note: note || null }));
    return { employee_id: employeeId, period, status: decision };
  }, { lockKey: "period:" + period });
}

async function finalizePeriod(db, period, user) {
  assertPeriod(period);
  if (await isFinalized(db, period)) throw httpError(409, `Period ${period} is already finalized`);
  const openEarlier = await db.all(`SELECT DISTINCT s.period FROM pay_period_summary s LEFT JOIN periods p USING (period)
    WHERE s.period < ? AND COALESCE(p.status,'open') <> 'finalized' ORDER BY s.period`, period);
  if (openEarlier.length) throw httpError(409, `Finalize earlier periods first: ${openEarlier.map((r) => r.period).join(", ")}`);
  // A day a seller entered must be approved by the hub's coacher (or the admin) before its money is made final.
  const unapproved = await db.get("SELECT COUNT(*) AS n FROM daily_log WHERE source = 'portal' AND confirmed_by IS NULL AND date >= ? AND date < ?", ...monthBounds(period));
  if (Number(unapproved.n) > 0) throw httpError(409, `${unapproved.n} day${Number(unapproved.n) > 1 ? "s" : ""} entered by sellers ${Number(unapproved.n) > 1 ? "are" : "is"} not approved yet. The coacher must approve ${Number(unapproved.n) > 1 ? "them" : "it"} (Live sales) before the month can be closed.`);
  await require("./recovery").autoBackup(db, `Before closing ${period}`, user);
  await runPeriod(db, period, user); // always finalize fresh numbers
  await withUser(db, user, async (t) => {
    const blocking = await t.all(`SELECT employee_id, status FROM pay_period_summary WHERE period = ? AND status IN ('pending_review','rejected')
      ORDER BY employee_id`, period);
    if (blocking.length) {
      throw httpError(409, `Resolve before finalizing: ${blocking.map((b) => `${b.employee_id} (${b.status})`).join(", ")}`);
    }
    await t.run(`UPDATE periods SET status = 'finalized', finalized_by = ?, finalized_at = ${NOW} WHERE period = ?`, user, period);
    await t.run(`INSERT INTO audit_log (table_name, row_key, action, changed_by) VALUES ('periods', ?, 'finalize', ?)`, period, user);
  }, { lockKey: "period:" + period });
  return getPeriod(db, period);
}

// Open a closed month again to correct it. The latest closed month first; a reason is kept in the audit trail, and a backup is made before.
async function reopenPeriod(db, period, user, reason) {
  assertPeriod(period);
  const why = String(reason || "").trim().slice(0, 300);
  if (why.length < 3) throw httpError(400, "Say why the month is being reopened");
  if (!(await isFinalized(db, period))) throw httpError(409, `${period} is not closed`);
  const later = await db.get("SELECT period FROM periods WHERE status = 'finalized' AND period > ? ORDER BY period LIMIT 1", period);
  if (later) throw httpError(409, `Reopen ${later.period} first: months are reopened latest first`);
  await require("./recovery").autoBackup(db, `Before reopening ${period}`, user);
  await withUser(db, user, async (t) => {
    await t.run("UPDATE periods SET status = 'open', finalized_by = NULL, finalized_at = NULL WHERE period = ?", period);
    await t.run("INSERT INTO audit_log (table_name, row_key, action, changed_by, new_value) VALUES ('periods', ?, 'reopen', ?, ?)", period, user, JSON.stringify({ reason: why }));
  }, { lockKey: "period:" + period });
  return getPeriod(db, period);
}

// The fields of a person's record that are their pay terms. People who may not see pay never receive them.
const PAY_FIELDS = ["basic_pay", "commission_rate", "base_commission_rate", "food_per_day", "food_min_days", "security_deduction_rule", "pay_scheme", "opening_balance", "team_commission_rate"];
// Bank details belong with pay: only the admin (view_pay) sees or sets them. Everyone else sees a person's sales, not their money.
const BANK_FIELDS = ["bank_name", "bank_code", "branch_code", "bank_account_no", "bank_account_verified"];
// What a person who may not see pay never receives about someone else.
const HIDDEN_FIELDS = [...PAY_FIELDS, ...BANK_FIELDS];
// What a hub user (coacher) can never set: pay terms, bank details and the target (the target decides the commission).
const LOCKED_FIELDS = [...HIDDEN_FIELDS, "target"];
const without = (row, keys) => { const o = { ...row }; for (const k of keys) delete o[k]; return o; };
const withoutPayFields = (row) => without(row, HIDDEN_FIELDS);
const withoutLockedFields = (row) => without(row, LOCKED_FIELDS);
// A change-log row of a person's record with the pay and bank values taken out of its old and new copies.
const stripStaffLog = (r) => {
  const strip = (json) => { try { return json ? JSON.stringify(withoutPayFields(JSON.parse(json))) : json; } catch { return json; } };
  return r.table_name === "staff" ? { ...r, old_value: strip(r.old_value), new_value: strip(r.new_value) } : r;
};

// noPay leaves out the pay calculations' own history (approvals of a person's pay), for people who may not see pay.
// Events about use rather than change: sign-ins, downloads, views. Only the admin sees them.
const ACCESS_TABLES = ["session", "export", "view", "backup"];

async function auditSearch(db, { table, key, user, from, to, action, limit = 300, noPay = false, noAccess = false } = {}) {
  if (table === "changes") { table = ""; noAccess = true; } // "Changes only": leave out views, downloads and sign-ins
  const where = [];
  const args = [];
  if (noAccess) { where.push("table_name <> ALL(?::text[])"); args.push(ACCESS_TABLES); }
  if (action) { where.push("action = ?"); args.push(String(action)); }
  if (noPay) where.push("table_name NOT IN ('pay_period_summary', 'settings')");
  if (table) { where.push("table_name = ?"); args.push(table); }
  if (key) { where.push("row_key = ?"); args.push(String(key)); }
  if (user) { where.push("lower(changed_by) = lower(?)"); args.push(user); }
  if (from) { where.push("changed_at >= ?"); args.push(from); }
  if (to) { where.push("changed_at < ((?::date) + 1)::text"); args.push(to); }
  args.push(Math.min(Number(limit) || 300, 2000));
  const rows = await db.all(`SELECT * FROM audit_log ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY id DESC LIMIT ?`, ...args);
  if (!noPay) return rows;
  // A change to a person's record shows, but not their pay terms or bank details.
  return rows.map(stripStaffLog);
}
const auditLog = auditSearch;

async function updateSettings(db, body, user) {
  const allowed = {
    company_return_rate: (v) => { const n = Number(v); if (!(n >= 0 && n <= 1)) throw httpError(400, "company_return_rate must be 0–1"); return String(n); },
    net_pay_change_threshold: (v) => { const n = Number(v); if (!(n > 0 && n <= 10)) throw httpError(400, "net_pay_change_threshold must be > 0"); return String(n); },
    stock_shortfall_threshold: (v) => { const n = Number(v); if (!(n >= 0)) throw httpError(400, "stock_shortfall_threshold must be ≥ 0"); return String(Math.round(n * 100)); },
    bank_format: (v) => String(v),
    closed_weekdays: (v) => {
      const days = String(v).split(",").map((s) => s.trim()).filter(Boolean);
      if (!days.every((d) => /^[0-6]$/.test(d))) throw httpError(400, "closed_weekdays must be numbers 0–6 separated by commas");
      return [...new Set(days)].join(",");
    },
    session_hours: (v) => { const n = Number(v); if (!(n >= 1 && n <= 168)) throw httpError(400, "session_hours must be 1–168"); return String(Math.round(n)); },
    company_account_no: (v) => String(v).trim(),
    company_name: (v) => String(v).trim(),
    shop_open: (v) => (v === true || v === "1" || v === 1 ? "1" : "0"),
    shop_phone: (v) => { const t = String(v ?? "").trim(); if (t.length > 40) throw httpError(400, "The shop phone number is too long"); return t; },
    shop_margin: (v) => { const n = Number(v); if (!(n >= 0 && n <= 1000)) throw httpError(400, "The shop margin must be from 0 to 1000 percent"); return String(Math.round(n * 10) / 10); },
    shop_note: (v) => { const t = String(v ?? "").trim(); if (t.length > 300) throw httpError(400, "The shop note can be up to 300 characters"); return t; },
    manager_commission_threshold: (v) => { const n = Number(v); if (!(n >= 0)) throw httpError(400, "manager_commission_threshold must be ≥ 0"); return String(Math.round(n * 100)); },
    manager_commission_high: (v) => { const n = Number(v); if (!(n >= 0 && n <= 1)) throw httpError(400, "manager_commission_high must be 0–1"); return String(n); },
    manager_commission_low: (v) => { const n = Number(v); if (!(n >= 0 && n <= 1)) throw httpError(400, "manager_commission_low must be 0–1"); return String(n); },
    manager_rent_default: (v) => { const n = Number(v); if (!(n >= 0)) throw httpError(400, "manager_rent_default must be ≥ 0"); return String(Math.round(n * 100)); },
    manager_hub_fee_default: (v) => { const n = Number(v); if (!(n >= 0)) throw httpError(400, "manager_hub_fee_default must be ≥ 0"); return String(Math.round(n * 100)); },
    product_seller_share: (v) => { const n = Number(v); if (!(n >= 0 && n <= 1)) throw httpError(400, "product_seller_share must be 0–1"); return String(n); },
    product_manager_share: (v) => { const n = Number(v); if (!(n >= 0 && n <= 1)) throw httpError(400, "product_manager_share must be 0–1"); return String(n); },
    manager_retain_threshold: (v) => { const n = Number(v); if (!(n >= 0)) throw httpError(400, "manager_retain_threshold must be ≥ 0"); return String(Math.round(n * 100)); },
    manager_retain_rate: (v) => { const n = Number(v); if (!(n >= 0 && n <= 1)) throw httpError(400, "manager_retain_rate must be 0–1"); return String(n); },
    senior_commission_rate: (v) => { const n = Number(v); if (!(n >= 0 && n <= 1)) throw httpError(400, "senior_commission_rate must be 0–1"); return String(n); },
    manager_own_sales_rate: (v) => { const n = Number(v); if (!(n >= 0 && n <= 1)) throw httpError(400, "manager_own_sales_rate must be 0–1"); return String(n); },
    manager_security_rate: (v) => { const n = Number(v); if (!(n >= 0 && n <= 1)) throw httpError(400, "manager_security_rate must be 0–1"); return String(n); },
    // Pay setup pre-filled for new staff at each position. People can still be given their own target and rates.
    position_defaults: (v) => {
      let o;
      try { o = typeof v === "string" ? JSON.parse(v) : v; } catch { throw httpError(400, "position_defaults must be valid JSON"); }
      if (!o || typeof o !== "object" || Array.isArray(o)) throw httpError(400, "position_defaults must be an object");
      const out = {};
      for (const [level, d] of Object.entries(o)) {
        if (!(level in LEVEL_RANK)) throw httpError(400, `No pay defaults for position ${level}`);
        const num = (k, max = Infinity) => { const n = Number(d[k] ?? 0); if (!(n >= 0 && n <= max)) throw httpError(400, `${level}: ${k} is invalid`); return n; };
        const scheme = d.pay_scheme === "tiered" ? "tiered" : "over_target";
        const rule = String(d.security_deduction_rule || "none");
        try { engine.parseSecurityRule(rule); } catch (e) { throw httpError(400, `${level}: ${e.message}`); }
        out[level] = {
          pay_scheme: scheme, target: num("target"), basic_pay: num("basic_pay"), commission_rate: num("commission_rate", 1),
          base_commission_rate: num("base_commission_rate", 1), food_per_day: num("food_per_day"), food_min_days: Math.round(num("food_min_days", 31)),
          security_deduction_rule: rule,
        };
      }
      return JSON.stringify(out);
    },
  };
  return withUser(db, user, async (t) => {
    for (const [k, v] of Object.entries(body)) {
      if (!allowed[k]) throw httpError(400, `Unknown setting ${k}`);
      const value = allowed[k](v);
      const old = (await t.get("SELECT value FROM settings WHERE key = ?", k))?.value;
      if (old === value) continue;
      await t.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", k, value);
      await t.run(`INSERT INTO audit_log (table_name, row_key, action, changed_by, old_value, new_value) VALUES ('settings', ?, 'update', ?, ?, ?)`,
        k, user, JSON.stringify(old), JSON.stringify(value));
    }
    return getSettings(t);
  });
}

// ---------------------------------------------------------------- analytics

function shiftPeriod(period, delta) {
  const [y, m] = period.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1 + delta, 1)).toISOString().slice(0, 7);
}
function daysOf(period) {
  const [y, m] = period.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

// Working days in the period that should have a daily entry (up to today for the current month).
function expectedDays(period, closedWeekdays) {
  const today = new Date().toISOString().slice(0, 10);
  const out = [];
  for (let d = 1; d <= daysOf(period); d++) {
    const date = `${period}-${String(d).padStart(2, "0")}`;
    if (date > today) break;
    if (closedWeekdays.includes(new Date(date + "T00:00:00Z").getUTCDay())) continue;
    out.push(date);
  }
  return out;
}

// range ({ from, to }) limits the sales and cash figures to those days; pay, stock counts and missing-sheet checks stay with the pay month.
async function dashboard(db, period, hub, range = null) {
  assertPeriod(period);
  if (range) {
    for (const k of ["from", "to"]) if (!DATE_RE.test(range[k] || "") || isNaN(Date.parse(range[k]))) throw httpError(400, "from and to must be YYYY-MM-DD");
    if (range.from > range.to) throw httpError(400, "The start date is after the end date");
    if ((Date.parse(range.to) - Date.parse(range.from)) / 864e5 > 366) throw httpError(400, "Choose a range of at most a year");
  }
  const settings = await getSettings(db);
  const closed = String(settings.closed_weekdays || "").split(",").filter(Boolean).map(Number);
  const hubs = (await db.all("SELECT * FROM hubs ORDER BY code")).filter((h) => !hub || h.code === hub);
  const staff = (await db.all("SELECT * FROM staff ORDER BY employee_id")).filter((s) => !hub || s.hub === hub);
  const ids = new Set(staff.map((s) => s.employee_id));
  const byId = new Map(staff.map((s) => [s.employee_id, s]));

  const daily = (await db.all(`SELECT employee_id, COUNT(*) AS days, SUM(business_amount) AS business, SUM(settle_up_minus) AS settle_up,
      SUM(personal_minus) AS personal, string_agg(date, ',') AS dates FROM daily_log WHERE date >= ? AND date < ? GROUP BY employee_id`, ...monthBounds(period)))
    .filter((r) => ids.has(r.employee_id));
  const weekly = (await db.all(`SELECT manager_id, COUNT(*) AS weeks, SUM(business_total) AS business FROM weekly_log
      WHERE week_start >= ? AND week_start < ? GROUP BY manager_id`, ...monthBounds(period))).filter((r) => ids.has(r.manager_id));
  const stock = (await db.all(`SELECT employee_id, SUM(shortfall_value) AS shortfall FROM stock_recon WHERE period = ? GROUP BY employee_id`, period))
    .filter((r) => ids.has(r.employee_id));
  const summaries = (await getPeriod(db, period, { detail: false })).rows.filter((r) => ids.has(r.employee_id));
  const dailyBy = new Map(daily.map((r) => [r.employee_id, r]));
  // The sales and cash numbers: the chosen days, or the whole pay month when no range is given.
  const sales = range ? (await db.all(`SELECT employee_id, SUM(business_amount) AS business, SUM(settle_up_minus) AS settle_up FROM daily_log
      WHERE date >= ? AND date <= ? GROUP BY employee_id`, range.from, range.to)).filter((r) => ids.has(r.employee_id)) : daily;
  // Days sellers entered themselves that nobody has approved yet, per hub, for the pay month (the hub cards show it as "to confirm").
  const unconfirmedBy = new Map((await db.all(`SELECT s.hub, COUNT(*) AS n FROM daily_log d JOIN staff s USING (employee_id)
      WHERE d.source = 'portal' AND d.confirmed_by IS NULL AND d.date >= ? AND d.date < ? GROUP BY s.hub`, ...monthBounds(period))).map((r) => [r.hub, Number(r.n)]));
  const sum = (arr, k) => arr.reduce((t, r) => t + (Number(r[k]) || 0), 0);
  const guys = summaries.filter((r) => r.role === "guy");
  const managers = summaries.filter((r) => r.role === "manager");

  const expected = expectedDays(period, closed);
  const activeGuys = staff.filter((s) => s.role === "guy" && s.status === "active");
  const completeness = activeGuys.map((s) => {
    const logged = new Set((dailyBy.get(s.employee_id)?.dates || "").split(",").filter(Boolean));
    const days = expected.filter((d) => (!s.join_date || d >= s.join_date) && (!s.leave_date || d <= s.leave_date)); // not before they joined or after they left
    const missing = days.filter((d) => !logged.has(d));
    return { employee_id: s.employee_id, name: s.name, hub: s.hub, expected: days.length, logged: days.length - missing.length, missing };
  });

  const byHub = hubs.map((h) => {
    const inHub = (r, col = "employee_id") => byId.get(r[col])?.hub === h.code;
    const hubGuys = guys.filter((r) => inHub(r));
    return {
      code: h.code, name: h.name,
      staff: staff.filter((s) => s.hub === h.code && s.status === "active").length,
      guys_business: sum(sales.filter((r) => inHub(r)), "business"),
      hub_business: sum(sales.filter((r) => inHub(r)), "business"),
      unconfirmed: unconfirmedBy.get(h.code) || 0,
      gross_pay: sum(hubGuys, "gross_earnings"),
      net_pay: sum(hubGuys, "net_pay"),
      to_bank: sum(hubGuys, "disbursed_amount"),
      manager_balance: sum(managers.filter((r) => inHub(r)), "closing_balance"),
      stock_shortfall: sum(stock.filter((r) => inHub(r)), "shortfall"),
    };
  });

  // Six-month trend in two queries.
  const first = shiftPeriod(period, -5);
  const trendRows = (await db.all(`SELECT p.period, p.role, p.net_pay, p.disbursed_amount, p.gross_earnings, s.hub
    FROM pay_period_summary p JOIN staff s USING (employee_id) WHERE p.period BETWEEN ? AND ?`, first, period)).filter((r) => !hub || r.hub === hub);
  const bizRows = (await db.all(`SELECT left(date, 7) AS period, employee_id, SUM(business_amount) AS b FROM daily_log
    WHERE date >= ? AND date < ? GROUP BY 1, 2`, first + "-01", monthBounds(period)[1])).filter((r) => ids.has(r.employee_id));
  const trend = [];
  for (let i = 5; i >= 0; i--) {
    const p = shiftPeriod(period, -i);
    const rows = trendRows.filter((r) => r.period === p);
    trend.push({
      period: p,
      business: sum(bizRows.filter((r) => r.period === p), "b"),
      gross_pay: sum(rows.filter((r) => r.role === "guy"), "gross_earnings"),
      net_pay: sum(rows.filter((r) => r.role === "guy"), "net_pay"),
      to_bank: sum(rows, "disbursed_amount"),
      calculated: rows.length > 0,
    });
  }

  const top = activeGuys.map((s) => {
    const b = Number(dailyBy.get(s.employee_id)?.business || 0);
    return { employee_id: s.employee_id, name: s.name, hub: s.hub, business: b, target: s.target, attainment: s.target ? b / s.target : null };
  }).sort((a, b) => b.business - a.business);

  const info = (await db.get("SELECT * FROM periods WHERE period = ?", period)) || { period, status: "open" };
  return {
    period, hub: hub || null, range: range || null, status: info.status, last_run_at: info.last_run_at || null, finalized_at: info.finalized_at || null,
    kpis: {
      guys_business: sum(sales, "business"),
      hub_business: sum(sales, "business"),
      settle_up: sum(sales, "settle_up"),
      stock_shortfall: sum(stock, "shortfall"),
      active_guys: activeGuys.length,
      active_managers: staff.filter((s) => s.role === "manager" && s.status === "active").length,
      calculated: summaries.length > 0,
      gross_pay: sum(guys, "gross_earnings"),
      net_pay: sum(guys, "net_pay"),
      to_bank: sum(summaries, "disbursed_amount"),
      manager_balance: sum(managers, "closing_balance"),
      pending: summaries.filter((r) => r.status === "pending_review").length,
      rejected: summaries.filter((r) => r.status === "rejected").length,
      missing_days: completeness.reduce((t, c) => t + c.missing.length, 0),
      // For the monthly checklist: days that have passed with no sheet (today is still being entered), and whether any stock count exists for the month.
      missing_days_past: completeness.reduce((t, c) => t + c.missing.filter((d) => d < new Date().toISOString().slice(0, 10)).length, 0),
      stock_counted: stock.length,
      // salaries of the month still waiting to be paid in full (for the checklist on Home)
      unpaid: summaries.filter((r) => r.pay_status === "pending" || r.pay_status === "part").length,
    },
    by_hub: byHub,
    trend,
    top,
    completeness,
    exceptions: summaries.filter((r) => r.flags.length).map((r) => ({
      employee_id: r.employee_id, name: r.name, hub: r.hub, status: r.status, net_pay: r.net_pay, flags: r.flags,
    })),
  };
}

async function employeeProfile(db, id) {
  const s = await db.get(`SELECT s.*, h.name AS hub_name, m.name AS manager_name, u.name AS upline_name FROM staff s JOIN hubs h ON h.code = s.hub
    LEFT JOIN staff m ON m.employee_id = s.manager_id LEFT JOIN staff u ON u.employee_id = s.upline_id WHERE s.employee_id = ?`, id);
  if (!s) throw httpError(404, "Employee not found");
  const history = (await db.all(`SELECT p.*, COALESCE(x.status,'open') AS period_status FROM pay_period_summary p
      LEFT JOIN periods x USING (period) WHERE employee_id = ? ORDER BY period DESC`, id))
    .map((r) => ({ ...r, detail: JSON.parse(r.detail), flags: JSON.parse(r.flags) }));
  const team = s.role === "manager"
    ? await db.all("SELECT employee_id, name, status, basic_pay, target FROM staff WHERE manager_id = ? ORDER BY employee_id", id) : [];
  const direct_reports = await db.all("SELECT employee_id, name, staff_level, status FROM staff WHERE upline_id = ? ORDER BY staff_level, employee_id", id);
  const changes = await db.all("SELECT * FROM audit_log WHERE table_name = 'staff' AND row_key = ? ORDER BY id DESC LIMIT 50", id);
  const security_held = history.reduce((t, r) => t + (r.detail.security_deducted || 0), 0);
  return { staff: s, history, team, direct_reports, changes, security_held };
}

async function balancesReport(db) {
  return db.all(`SELECT DISTINCT ON (s.employee_id) s.employee_id, s.name, s.role, s.hub, s.status, p.period, p.closing_balance,
      COALESCE(x.status,'open') AS period_status
    FROM staff s JOIN pay_period_summary p ON p.employee_id = s.employee_id LEFT JOIN periods x ON x.period = p.period
    ORDER BY s.employee_id, p.period DESC`).then((rows) => rows.sort((a, b) => a.closing_balance - b.closing_balance));
}

async function stockReport(db, period) {
  assertPeriod(period);
  return db.all(`SELECT k.*, s.name, s.hub FROM stock_recon k JOIN staff s USING (employee_id) WHERE k.period = ?
    ORDER BY k.shortfall_value DESC, s.hub, k.employee_id`, period);
}

// ---------------------------------------------------------------- employee documents

const DOC_TYPES = ["nic", "bank_book", "ol_results", "other"];
const DOC_MIME = ["image/jpeg", "image/png", "image/webp", "application/pdf"];
const DOC_MAX_BYTES = 3_000_000; // keeps the upload under the host's request limit once base64-encoded

async function docStaff(db, employeeId, scopeHub) {
  const s = await db.get("SELECT employee_id, hub, role FROM staff WHERE employee_id = ?", employeeId);
  if (!s) throw httpError(404, "Employee not found");
  if (scopeHub && s.hub !== scopeHub) throw httpError(403, "Outside your hub");
  return s;
}

async function listDocuments(db, employeeId, scopeHub) {
  await docStaff(db, employeeId, scopeHub);
  return db.all(`SELECT id, employee_id, doc_type, file_name, mime, size_bytes, uploaded_by, uploaded_at FROM staff_documents
    WHERE employee_id = ? ORDER BY doc_type, id`, employeeId);
}

async function addDocument(db, employeeId, body, user, scopeHub) {
  await docStaff(db, employeeId, scopeHub);
  const name = String(body.file_name || "").trim().replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 120);
  if (!DOC_TYPES.includes(body.doc_type)) throw httpError(400, `doc_type must be one of ${DOC_TYPES.join(", ")}`);
  if (!name) throw httpError(400, "file_name is required");
  if (!DOC_MIME.includes(body.mime)) throw httpError(400, "Only JPG, PNG, WebP or PDF files can be uploaded");
  const data = String(body.data || "").replace(/^data:[^,]*,/, "");
  if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) throw httpError(400, "The file could not be read");
  const size = Buffer.from(data, "base64").length;
  if (size > DOC_MAX_BYTES) throw httpError(413, "The file is larger than 3 MB — scan or photograph it at a lower quality");
  return withUser(db, user, async (t) => {
    const row = await t.get(`INSERT INTO staff_documents (employee_id, doc_type, file_name, mime, size_bytes, data, uploaded_by) VALUES (?,?,?,?,?,?,?)
      RETURNING id, employee_id, doc_type, file_name, mime, size_bytes, uploaded_by, uploaded_at`, employeeId, body.doc_type, name, body.mime, size, data, user);
    await t.run(`INSERT INTO audit_log (table_name, row_key, action, changed_by, new_value) VALUES ('staff_documents', ?, 'upload', ?, ?)`,
      employeeId, user, JSON.stringify({ id: row.id, doc_type: row.doc_type, file_name: row.file_name, size_bytes: size }));
    return row;
  });
}

async function getDocument(db, id, scopeHub) {
  const d = await db.get("SELECT * FROM staff_documents WHERE id = ?", Number(id));
  if (!d) throw httpError(404, "Document not found");
  await docStaff(db, d.employee_id, scopeHub);
  return { ...d, buffer: Buffer.from(d.data, "base64") };
}

async function deleteDocument(db, id, user, scopeHub) {
  const d = await db.get("SELECT id, employee_id, doc_type, file_name FROM staff_documents WHERE id = ?", Number(id));
  if (!d) throw httpError(404, "Document not found");
  await docStaff(db, d.employee_id, scopeHub);
  return withUser(db, user, async (t) => {
    await t.run("DELETE FROM staff_documents WHERE id = ?", d.id);
    await t.run(`INSERT INTO audit_log (table_name, row_key, action, changed_by, old_value) VALUES ('staff_documents', ?, 'delete', ?, ?)`,
      d.employee_id, user, JSON.stringify(d));
    return { deleted: true };
  });
}

async function commissionReport(db, period) {
  return (await getPeriod(db, period)).rows.filter((r) => r.role === "guy").map((r) => ({
    employee_id: r.employee_id, name: r.name, hub: r.hub, business: r.detail.total_business, target: r.detail.target,
    over_target: r.detail.over_target_amount, rate: r.detail.commission_rate,
    // Commission earned on sales: the base commission below the target, plus the over-target income (tiered scheme) or the commission over target.
    commission: r.detail.earnings.filter((e) => /^(Commission|Extra pay above target)/.test(e.label)).reduce((t, e) => t + e.amount, 0),
  })).sort((a, b) => b.commission - a.commission);
}

async function reviewQueue(db, hub) {
  return (await db.all(`SELECT p.*, s.name, s.hub, s.staff_level FROM pay_period_summary p JOIN staff s USING (employee_id)
      LEFT JOIN periods x USING (period)
      WHERE p.status IN ('pending_review','rejected') AND COALESCE(x.status,'open') = 'open' ORDER BY p.period, s.hub, p.employee_id`))
    .filter((r) => !hub || r.hub === hub)
    .map((r) => ({ ...r, detail: JSON.parse(r.detail), flags: JSON.parse(r.flags) }));
}

async function listPeriods(db) {
  return db.all(`SELECT p.period, COALESCE(x.status,'open') AS status, x.finalized_by, x.finalized_at, x.last_run_at, COUNT(*) AS employees,
      COUNT(*) FILTER (WHERE p.status = 'pending_review') AS pending, COUNT(*) FILTER (WHERE p.status = 'rejected') AS rejected,
      SUM(p.disbursed_amount) AS to_bank, SUM(CASE WHEN p.role = 'guy' THEN p.net_pay ELSE 0 END) AS net_pay
    FROM pay_period_summary p LEFT JOIN periods x USING (period)
    GROUP BY p.period, x.status, x.finalized_by, x.finalized_at, x.last_run_at ORDER BY p.period DESC`);
}

module.exports = {
  weeklyView,
  ENTITIES, listEntries, createEntry, updateEntry, deleteEntry, bulkUpsert,
  runPeriod, getPeriod, getPeriodRow, review, finalizePeriod, reopenPeriod, auditLog, auditSearch, updateSettings, isFinalized, httpError, assertPeriod,
  PAY_FIELDS, HIDDEN_FIELDS, LOCKED_FIELDS, withoutPayFields, withoutLockedFields, stripStaffLog, ACCESS_TABLES, listDocuments, addDocument, getDocument, deleteDocument, LEVEL_RANK, LEVEL_NAME, MANAGER_LEVELS,
  dashboard, employeeProfile, balancesReport, stockReport, commissionReport, reviewQueue, listPeriods, shiftPeriod,
};
