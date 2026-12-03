// Customer accounts for the public shop: create an account, sign in, keep a delivery address, and see your own orders.
// These are NOT staff logins. They live in their own tables, have their own session cookie (csid), and carry no permissions: a customer can
// only ever read and change their own details and their own orders.
const crypto = require("crypto");
const { withUser, httpError } = require("./db");
const { hashPassword, verifyPassword } = require("./auth");
const shop = require("./shop");

const NOW = "now_iso()";
const SESSION_DAYS = 30;
const MAX_FAILS = 10, LOCK_MINUTES = 15;
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

const publicCustomer = (c) => c && ({ id: Number(c.id), name: c.name, phone: c.phone, address: c.address || "", district: c.district || "", created_at: c.created_at });

function checkPassword(pw) {
  if (typeof pw !== "string" || pw.length < 8) throw httpError(400, "Your password must be at least 8 characters");
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) throw httpError(400, "Your password must have letters and numbers");
  if (pw.length > 100) throw httpError(400, "That password is too long");
}
const clean = (raw, label, { min = 0, max }) => {
  const v = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (v.length < min) throw httpError(400, `Please enter ${label}`);
  if (v.length > max) throw httpError(400, `${label[0].toUpperCase()}${label.slice(1)} is too long (up to ${max} characters)`);
  return v;
};

async function startSession(db, customerId) {
  const token = crypto.randomBytes(32).toString("hex");
  await db.tx(async (t) => {
    await t.run(`DELETE FROM shop_customer_sessions WHERE expires_at < ${NOW}`);
    await t.run(`INSERT INTO shop_customer_sessions (token_hash, customer_id, expires_at)
      VALUES (?, ?, to_char((now() + make_interval(days => ?)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))`, sha256(token), customerId, SESSION_DAYS);
    await t.run(`UPDATE shop_customers SET last_login_at = ${NOW}, fails = 0, fail_at = NULL WHERE id = ?`, customerId);
  });
  return { token, maxAge: SESSION_DAYS * 86400 };
}

async function register(db, body) {
  const name = clean(body.name, "your name", { min: 2, max: 80 });
  const phone = shop.cleanPhone(body.phone);
  if (!phone) throw httpError(400, "Please enter your mobile number, for example 077 123 4567");
  checkPassword(body.password);
  if (body.password !== body.password2) throw httpError(400, "The two passwords are not the same");
  // A hidden field real visitors never fill in.
  if (String(body.website || "").trim()) throw httpError(400, "Could not create the account");
  let row;
  try {
    row = await withUser(db, "shop", (t) => t.get(`INSERT INTO shop_customers (name, phone, password_hash) VALUES (?,?,?) RETURNING *`, name, phone, hashPassword(body.password)));
  } catch (err) {
    if (err.code === "23505") throw httpError(409, "There is already an account with this mobile number. Please sign in instead");
    throw err;
  }
  const s = await startSession(db, row.id);
  return { ...s, customer: publicCustomer(row) };
}

async function login(db, body) {
  const phone = shop.cleanPhone(body.phone);
  const c = phone ? await db.get("SELECT * FROM shop_customers WHERE phone = ?", phone) : null;
  if (c && c.fails >= MAX_FAILS && c.fail_at && Date.parse(c.fail_at) > Date.now() - LOCK_MINUTES * 60e3) {
    throw httpError(429, `Too many wrong passwords. Please try again in ${LOCK_MINUTES} minutes`);
  }
  // The same time and the same words whether the number is unknown or the password is wrong.
  const ok = verifyPassword(String(body.password || ""), c ? c.password_hash : "scrypt$00$00") && !!c;
  if (!ok) {
    if (c) await db.run(`UPDATE shop_customers SET fails = CASE WHEN fail_at > ? THEN fails + 1 ELSE 1 END, fail_at = ${NOW} WHERE id = ?`, new Date(Date.now() - LOCK_MINUTES * 60e3).toISOString(), c.id);
    throw httpError(401, "That mobile number and password do not match");
  }
  const s = await startSession(db, c.id);
  return { ...s, customer: publicCustomer(c) };
}

async function fromToken(db, token) {
  if (!token || !/^[0-9a-f]{64}$/.test(token)) return null;
  const c = await db.get(`SELECT c.* FROM shop_customer_sessions s JOIN shop_customers c ON c.id = s.customer_id WHERE s.token_hash = ? AND s.expires_at > ${NOW}`, sha256(token));
  return publicCustomer(c) || null;
}

async function logout(db, token) {
  if (token) await db.run("DELETE FROM shop_customer_sessions WHERE token_hash = ?", sha256(token));
}

async function update(db, customer, body) {
  const name = body.name === undefined ? customer.name : clean(body.name, "your name", { min: 2, max: 80 });
  const address = body.address === undefined ? customer.address : clean(body.address, "your address", { max: 300 });
  const district = body.district === undefined ? customer.district : clean(body.district, "the town or district", { max: 60 });
  await db.run("UPDATE shop_customers SET name = ?, address = ?, district = ? WHERE id = ?", name, address || null, district || null, customer.id);
  return { ...customer, name, address, district };
}

// After an order, keep the address for next time if the account has none yet.
async function rememberAddress(db, customer, body) {
  if (customer.address) return;
  const address = String(body.address || "").replace(/\s+/g, " ").trim().slice(0, 300);
  const district = String(body.district || "").replace(/\s+/g, " ").trim().slice(0, 60);
  if (address) await db.run("UPDATE shop_customers SET address = ?, district = ? WHERE id = ? AND address IS NULL", address, district || null, customer.id);
}

async function changePassword(db, customer, body) {
  const c = await db.get("SELECT password_hash FROM shop_customers WHERE id = ?", customer.id);
  if (!verifyPassword(String(body.current || ""), c.password_hash)) throw httpError(400, "Your current password is not right");
  checkPassword(body.password);
  await db.run("UPDATE shop_customers SET password_hash = ? WHERE id = ?", hashPassword(body.password), customer.id);
  return { ok: true };
}

// A customer's own orders, newest first, with every line.
async function myOrders(db, customer) {
  const rows = await db.all("SELECT * FROM shop_orders WHERE customer_id = ? ORDER BY id DESC LIMIT 100", customer.id);
  return (await shop.withLines(db, rows)).map(({ staff_note, updated_by, created_by, customer_id, ...o }) => o); // the office's notes stay with the office
}

// A customer may cancel an order that the office has not confirmed yet.
async function cancelOrder(db, customer, id) {
  const o = await db.get("SELECT id, status FROM shop_orders WHERE id = ? AND customer_id = ?", Number(id), customer.id);
  if (!o) throw httpError(404, "Order not found");
  if (o.status !== "new") throw httpError(409, o.status === "cancelled" ? "This order is already cancelled" : "We have already confirmed this order. Please phone us to change it");
  await withUser(db, `customer:${customer.id}`, (t) => t.run("UPDATE shop_orders SET status = 'cancelled', staff_note = 'Cancelled by the customer', updated_by = ?, updated_at = now_iso() WHERE id = ? AND status = 'new'", `customer:${customer.id}`, o.id));
  return { id: o.id, status: "cancelled" };
}

module.exports = { register, login, fromToken, logout, update, rememberAddress, changePassword, myOrders, cancelOrder };
