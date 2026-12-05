// Getting back from a mistake:
//   restore        put a deleted or changed record back to what the audit trail saved (admin)
//   deleted products   a product deleted with its stock is kept whole for a while and can be restored
//   auto backups   a full copy of the data is kept inside the database before risky actions and once a day, so the admin can download one
const { withUser, httpError, AUDITED } = require("./db");

// Everything in a downloaded or automatic backup. (The audit trail is only in the download; a copy of the backups is never put inside a backup.)
const BACKUP_TABLES = ["settings", "hubs", "users", "staff", "daily_log", "weekly_log", "stock_recon", "hub_stock", "allowances", "loans", "loan_repayments", "products", "product_receipts",
  "hub_issues", "stock_issues", "stock_returns", "sale_lines", "periods", "pay_period_summary", "cash_handovers", "cash_book_entries", "salary_payments", "hub_week_counts", "stock_damage", "deleted_products", "shop_orders", "shop_order_lines", "shop_customers", "shop_items", "shop_variants"];
const KEEP_BACKUPS = 10;

// ---- restore a record from the audit trail
const NO_RESTORE = new Set(["users"]); // a login's password is not kept in the trail
const ident = (s) => `"${String(s).replace(/"/g, '""')}"`;
const parse = (s) => { try { return s ? JSON.parse(s) : null; } catch { return null; } };

function dbError(err) {
  if (err.status) return err;
  if (err.code === "23505") return httpError(409, "That record already exists again, so there is nothing to put back");
  if (err.code === "23503") return httpError(409, "Something this record belongs to (a person, a product or a hub) has since been removed, so it cannot be put back yet");
  if (/finalized|locked/i.test(String(err.message))) return httpError(409, "That record is in a month that is already closed. Reopen the month first");
  return err;
}

async function restore(db, user, auditId) {
  const a = await db.get("SELECT * FROM audit_log WHERE id = ?", Number(auditId));
  if (!a) throw httpError(404, "That entry was not found in the audit trail");
  const def = AUDITED[a.table_name];
  if (!def || NO_RESTORE.has(a.table_name)) throw httpError(400, "That kind of record cannot be put back from the audit trail");
  if (!["delete", "update"].includes(a.action)) throw httpError(400, "Only a deleted or changed record can be put back");
  const old = parse(a.old_value);
  if (!old || typeof old !== "object") throw httpError(400, "The audit trail did not keep the earlier values of this record");
  const t = a.table_name, key = def.key;
  const cols = (await db.all("SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ?", t)).map((r) => r.column_name);
  const use = Object.keys(old).filter((k) => cols.includes(k));
  if (!use.length) throw httpError(400, "The earlier values do not match this record any more");
  const exists = async (x) => !!(await x.get(`SELECT 1 AS x FROM ${ident(t)} WHERE ${ident(key)}::text = ?`, String(a.row_key)));
  try {
    await withUser(db, user.username, async (x) => {
      if (a.action === "delete") {
        if (await exists(x)) throw httpError(409, "That record already exists again, so there is nothing to put back");
        await x.run(`INSERT INTO ${ident(t)} (${use.map(ident).join(", ")}) SELECT ${use.map(ident).join(", ")} FROM jsonb_populate_record(NULL::${ident(t)}, ?::jsonb)`, JSON.stringify(old));
      } else {
        if (!(await exists(x))) throw httpError(409, "That record has been deleted since, so it cannot be set back. Restore its deletion first");
        const set = use.filter((k) => k !== key).map((k) => `${ident(k)} = r.${ident(k)}`).join(", ");
        if (!set) throw httpError(400, "Nothing to change");
        await x.run(`UPDATE ${ident(t)} SET ${set} FROM jsonb_populate_record(NULL::${ident(t)}, ?::jsonb) r WHERE ${ident(t)}.${ident(key)}::text = ?`, JSON.stringify(old), String(a.row_key));
      }
    });
  } catch (err) { throw dbError(err); }
  return { restored: true, table: t, key: a.row_key, action: a.action };
}

// ---- deleted products
const CHILDREN = ["product_receipts", "hub_issues", "stock_issues", "stock_returns", "sale_lines", "stock_damage", "hub_week_counts"]; // parents first

// Called inside the delete: keeps the product and everything that goes with it as one saved copy.
async function keepProduct(t, product, user) {
  const snap = { product: await t.get("SELECT * FROM products WHERE id = ?", product.id), rows: {} };
  for (const table of CHILDREN) snap.rows[table] = await t.all(`SELECT * FROM ${table} WHERE product_id = ?`, product.id);
  await t.run("INSERT INTO deleted_products (product_id, name, snapshot, deleted_by) VALUES (?,?,?,?)", product.id, product.name, JSON.stringify(snap), user);
}

async function deletedProducts(db) {
  const rows = await db.all("SELECT id, product_id, name, deleted_by, deleted_at, restored_at, length(snapshot) AS size FROM deleted_products ORDER BY id DESC LIMIT 50");
  return rows.map((r) => ({ id: Number(r.id), product_id: Number(r.product_id), name: r.name, deleted_by: r.deleted_by, deleted_at: r.deleted_at, restored_at: r.restored_at, size: Number(r.size) }));
}

async function restoreProduct(db, user, id) {
  const d = await db.get("SELECT * FROM deleted_products WHERE id = ?", Number(id));
  if (!d) throw httpError(404, "That deleted product was not found");
  if (d.restored_at) throw httpError(409, "That product has already been restored");
  const snap = parse(d.snapshot);
  if (!snap?.product) throw httpError(409, "The saved copy of this product is damaged");
  if (await db.get("SELECT 1 AS x FROM products WHERE lower(name) = lower(?)", d.name)) throw httpError(409, `A product called ${d.name} exists now. Rename or delete it first, then restore`);
  try {
    await withUser(db, user.username, async (t) => {
      const cols = Object.keys(snap.product);
      await t.run(`INSERT INTO products (${cols.map(ident).join(", ")}) SELECT ${cols.map(ident).join(", ")} FROM jsonb_populate_record(NULL::products, ?::jsonb)`, JSON.stringify(snap.product));
      for (const table of CHILDREN) {
        const rows = snap.rows?.[table] || [];
        if (!rows.length) continue;
        const c = Object.keys(rows[0]);
        await t.run(`INSERT INTO ${table} (${c.map(ident).join(", ")}) SELECT ${c.map(ident).join(", ")} FROM jsonb_populate_recordset(NULL::${table}, ?::jsonb)`, JSON.stringify(rows));
      }
      await t.run("UPDATE deleted_products SET restored_at = now_iso(), restored_by = ? WHERE id = ?", user.username, d.id);
    }, { lockKey: "office-stock" });
  } catch (err) { throw dbError(err); }
  return { restored: true, name: d.name, pieces: Object.values(snap.rows || {}).reduce((n, r) => n + r.length, 0) };
}

// ---- backups kept in the database
async function exportAll(db, { withAudit = false, by = "", note = "" } = {}) {
  const out = { exported_at: new Date().toISOString(), exported_by: by, schema: require("./db").SCHEMA_VERSION, note, tables: {} };
  for (const t of [...BACKUP_TABLES, ...(withAudit ? ["audit_log"] : [])]) {
    out.tables[t] = (await db.all(`SELECT * FROM ${t}`)).map((r) => (t === "users" || t === "shop_customers" ? { ...r, password_hash: undefined } : r));
  }
  return out;
}

async function autoBackup(db, reason, by = "system") {
  const data = JSON.stringify(await exportAll(db, { by, note: reason }));
  const row = await db.get("INSERT INTO auto_backups (reason, created_by, data) VALUES (?,?,?) RETURNING id, created_at", reason, by, data);
  await db.run(`DELETE FROM auto_backups WHERE id NOT IN (SELECT id FROM auto_backups ORDER BY id DESC LIMIT ${KEEP_BACKUPS})`);
  return { id: Number(row.id), created_at: row.created_at };
}

async function listBackups(db) {
  return (await db.all("SELECT id, created_at, reason, created_by, length(data) AS size FROM auto_backups ORDER BY id DESC")).map((r) => ({ id: Number(r.id), created_at: r.created_at, reason: r.reason, created_by: r.created_by, size: Number(r.size) }));
}

async function getBackup(db, id) {
  const r = await db.get("SELECT id, created_at, data FROM auto_backups WHERE id = ?", Number(id));
  if (!r) throw httpError(404, "That backup was not found");
  return { download: r.data, filename: `payroll-auto-backup-${String(r.created_at).slice(0, 10)}-${r.id}.json`, type: "application/json; charset=utf-8" };
}

// One automatic backup a day: made when the server starts and checked every hour after that.
async function dailyBackup(db) {
  const last = await db.get("SELECT created_at FROM auto_backups ORDER BY id DESC LIMIT 1");
  if (last && Date.now() - Date.parse(last.created_at) < 23 * 3600e3) return null;
  return autoBackup(db, "Daily backup", "system");
}

module.exports = { restore, keepProduct, deletedProducts, restoreProduct, exportAll, autoBackup, listBackups, getBackup, dailyBackup, BACKUP_TABLES, NO_RESTORE };
