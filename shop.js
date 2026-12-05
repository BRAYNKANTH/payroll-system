// The public shop (wec.lk): customers see the shop's own catalogue with prices and place an order; the office handles the orders.
//
//   catalog / image / placeOrder   open to everyone, no sign-in. Prices always come from shop_variants, never from the customer's browser.
//   listOrders / setOrderStatus    the admin (permission manage_orders) works through the orders: new, confirmed, delivered or cancelled.
//   setImage / removeImage         the admin gives a catalogue item a photo (the catalogue itself is managed in shopcatalog.js).
// An order is only a request: it does not touch stock or the payroll sales. Payment is cash on delivery.
const { withUser, getSettings, httpError } = require("./db");

const STATUSES = ["new", "confirmed", "delivered", "cancelled"];
const MAX_LINES = 40, MAX_QTY = 100, MAX_IMAGE_BYTES = 300 * 1024;
const PER_PHONE_PER_HOUR = 5, ALL_PER_HOUR = 200;

const text = (raw, label, { min = 0, max }) => {
  const v = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (v.length < min) throw httpError(400, `Please enter ${label}`);
  if (v.length > max) throw httpError(400, `${label[0].toUpperCase()}${label.slice(1)} is too long (up to ${max} characters)`);
  return v;
};

// The shop front: the company's details and everything the customer may order. What is sold here is the shop's own catalogue (shop_items), never
// the distributors' products. A customer buys a "variant": a size or colour of an item, or the item itself when it has no choice. So `products`
// has one entry per variant (id = the variant), and entries of the same item share `item`, `name`, the picture and the description; the page groups
// them into one card with a drop-down. `title` is the full name of that variant, for the cart and for orders. Costs never leave the server.
async function catalog(db) {
  const s = await getSettings(db);
  const items = await db.all(`SELECT i.id, i.name, i.category, i.description, i.option_name, im.updated_at AS image_at
    FROM shop_items i LEFT JOIN shop_item_images im ON im.item_id = i.id WHERE i.active ORDER BY i.position, lower(i.name)`);
  const vars = await db.all(`SELECT v.id, v.item_id, v.label, v.price FROM shop_variants v JOIN shop_items i ON i.id = v.item_id
    WHERE i.active AND v.price IS NOT NULL ORDER BY v.position, v.price, v.id`);
  const by = new Map();
  for (const v of vars) { const k = String(v.item_id); if (!by.has(k)) by.set(k, []); by.get(k).push(v); }
  const products = [];
  for (const i of items) {
    for (const v of by.get(String(i.id)) || []) {
      products.push({ id: Number(v.id), item: Number(i.id), name: i.name, label: v.label || "", title: v.label ? `${i.name} (${v.label})` : i.name,
        price: Number(v.price), category: i.category, option_name: i.option_name || "", description: i.description || "", image: i.image_at || null });
    }
  }
  return { company: s.company_name || "", open: s.shop_open !== "0", phone: s.shop_phone || "", note: s.shop_note || "", products };
}

// An item's photo, for the <img> in the shop. Only an item that is on sale has one.
async function image(db, id) {
  const r = await db.get(`SELECT m.mime, m.data FROM shop_item_images m JOIN shop_items i ON i.id = m.item_id WHERE m.item_id = ? AND i.active`, Number(id));
  if (!r) throw httpError(404, "No picture");
  return { file: Buffer.from(r.data, "base64"), type: r.mime, filename: `item-${id}`, cache: "public, max-age=86400" };
}

function sniff(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length > 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buf.length > 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

async function setImage(db, id, body, user) {
  const p = await db.get("SELECT id, name FROM shop_items WHERE id = ?", Number(id));
  if (!p) throw httpError(404, "Product not found");
  const b64 = String(body.data || "").replace(/^data:[^,]*;base64,/, "").replace(/\s/g, "");
  if (!b64 || !/^[A-Za-z0-9+/]+=*$/.test(b64)) throw httpError(400, "Choose a picture (JPEG, PNG or WebP)");
  const buf = Buffer.from(b64, "base64");
  if (buf.length > MAX_IMAGE_BYTES) throw httpError(413, "That picture is too big. Choose a smaller one (under 300 KB)");
  const mime = sniff(buf);
  if (!mime) throw httpError(400, "That file is not a JPEG, PNG or WebP picture");
  await withUser(db, user, (t) => t.run(`INSERT INTO shop_item_images (item_id, mime, data) VALUES (?,?,?)
    ON CONFLICT (item_id) DO UPDATE SET mime = excluded.mime, data = excluded.data, updated_at = now_iso()`, p.id, mime, b64));
  return { product: p.name, bytes: buf.length };
}

async function removeImage(db, id, user) {
  await withUser(db, user, (t) => t.run("DELETE FROM shop_item_images WHERE item_id = ?", Number(id)));
  return { removed: true };
}

// A customer places an order. Everything is checked here: the products must still be on sale, the prices are the shop's own, the total is worked out here.
// A phone number without spaces, dashes or brackets, or null when it cannot be a phone number.
const cleanPhone = (raw) => { const p = String(raw ?? "").replace(/[\s\-().]/g, ""); return /^\+?\d{9,13}$/.test(p) ? p : null; };

async function placeOrder(db, body, customerId = null) {
  const s = await getSettings(db);
  if (s.shop_open === "0") throw httpError(409, "The shop is not taking orders right now. Please try again later");
  // A hidden field real visitors never fill in: a robot that does gets a normal-looking answer and nothing is saved.
  if (String(body.website || "").trim()) return { order_no: "WEC-0000", total: 0 };

  const name = text(body.name, "your name", { min: 2, max: 80 });
  const phone = cleanPhone(body.phone);
  if (!phone) throw httpError(400, "Please enter a phone number we can call, for example 077 123 4567");
  const address = text(body.address, "your delivery address", { min: 8, max: 300 });
  const district = text(body.district, "the town or district", { max: 60 }) || null;
  const note = text(body.note, "the note", { max: 300 }) || null;

  const asked = new Map();
  if (!Array.isArray(body.items) || !body.items.length) throw httpError(400, "Your cart is empty");
  if (body.items.length > MAX_LINES) throw httpError(400, `An order can have up to ${MAX_LINES} different products`);
  for (const it of body.items) {
    const id = Number(it?.product_id), qty = Number(it?.qty);
    if (!Number.isInteger(id) || id < 1 || !Number.isInteger(qty) || qty < 1) throw httpError(400, "Something in your cart is not right. Please check the quantities");
    asked.set(id, (asked.get(id) || 0) + qty);
  }

  const since = new Date(Date.now() - 3600e3).toISOString();
  return withUser(db, "shop", async (t) => {
    const byPhone = Number((await t.get("SELECT COUNT(*) AS n FROM shop_orders WHERE phone = ? AND created_at > ?", phone, since)).n);
    if (byPhone >= PER_PHONE_PER_HOUR) throw httpError(429, "You have already sent several orders in the last hour. Please wait, or phone us");
    if (Number((await t.get("SELECT COUNT(*) AS n FROM shop_orders WHERE created_at > ?", since)).n) >= ALL_PER_HOUR) throw httpError(429, "We are getting a lot of orders right now. Please try again in a few minutes");

    const lines = [];
    let total = 0;
    for (const [id, qty] of asked) {
      if (qty > MAX_QTY) throw httpError(400, `You can order up to ${MAX_QTY} of one product. For more, please phone us`);
      const p = await t.get("SELECT v.id, v.price, v.label, i.name FROM shop_variants v JOIN shop_items i ON i.id = v.item_id WHERE v.id = ? AND i.active AND v.price IS NOT NULL", id);
      if (!p) throw httpError(409, "One of the products in your cart is no longer available. Please refresh the page and check your cart");
      lines.push({ id: Number(p.id), name: p.label ? `${p.name} (${p.label})` : p.name, price: Number(p.price), qty });
      total += Number(p.price) * qty;
    }
    const order = await t.get(`INSERT INTO shop_orders (customer_name, phone, address, district, note, total, customer_id) VALUES (?,?,?,?,?,?,?) RETURNING id`,
      name, phone, address, district, note, total, customerId);
    for (const l of lines) await t.run("INSERT INTO shop_order_lines (order_id, variant_id, name, unit_price, qty) VALUES (?,?,?,?,?)", order.id, l.id, l.name, l.price, l.qty);
    return { order_no: orderNo(order.id), total, items: lines.reduce((n, l) => n + l.qty, 0) };
  });
}

const orderNo = (id) => `WEC-${String(id).padStart(4, "0")}`;

// ---- the office
async function listOrders(db, { status, limit } = {}) {
  if (status && status !== "all" && !STATUSES.includes(status)) throw httpError(400, "Unknown status");
  const n = Math.min(Math.max(Number(limit) || 200, 1), 500);
  const rows = status && status !== "all"
    ? await db.all("SELECT * FROM shop_orders WHERE status = ? ORDER BY id DESC LIMIT ?", status, n)
    : await db.all("SELECT * FROM shop_orders ORDER BY id DESC LIMIT ?", n);
  // The office also sees whether the customer ordered with an account or as a guest.
  return (await withLines(db, rows)).map((o) => ({ ...o, has_account: o.customer_id !== null && o.customer_id !== undefined }));
}

// Orders with their lines (what was ordered, at the price of that day). Used by the office and by a customer's own order list.
async function withLines(db, rows) {
  const lines = rows.length ? await db.all(`SELECT order_id, variant_id AS product_id, name, unit_price, qty FROM shop_order_lines WHERE order_id IN (${rows.map(() => "?").join(",")}) ORDER BY id`, ...rows.map((r) => r.id)) : [];
  const by = new Map();
  for (const l of lines) {
    const k = String(l.order_id);
    if (!by.has(k)) by.set(k, []);
    by.get(k).push({ product_id: l.product_id === null ? null : Number(l.product_id), name: l.name, price: Number(l.unit_price), qty: Number(l.qty) });
  }
  return rows.map((r) => ({ ...r, id: Number(r.id), total: Number(r.total), order_no: orderNo(r.id), items: by.get(String(r.id)) || [] }));
}

async function counts(db) {
  const rows = await db.all("SELECT status, COUNT(*) AS n FROM shop_orders GROUP BY status");
  const out = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const r of rows) out[r.status] = Number(r.n);
  return out;
}

async function setOrderStatus(db, id, body, user) {
  const o = await db.get("SELECT id, status FROM shop_orders WHERE id = ?", Number(id));
  if (!o) throw httpError(404, "Order not found");
  const status = body.status === undefined ? o.status : String(body.status);
  if (!STATUSES.includes(status)) throw httpError(400, "Unknown status");
  const staffNote = body.staff_note === undefined ? undefined : text(body.staff_note, "the note", { max: 300 }) || null;
  await withUser(db, user, (t) => (staffNote === undefined
    ? t.run("UPDATE shop_orders SET status = ?, updated_by = ?, updated_at = now_iso() WHERE id = ?", status, user, o.id)
    : t.run("UPDATE shop_orders SET status = ?, staff_note = ?, updated_by = ?, updated_at = now_iso() WHERE id = ?", status, staffNote, user, o.id)));
  return { id: o.id, status };
}

// The office corrects an order that is still open (new or confirmed): the customer's details and the lines. A line keeps the price it had unless the
// office types another one (a discount, say); a product added now takes today's price. The total is always worked out here.
async function editOrder(db, id, body, user) {
  const o = await db.get("SELECT * FROM shop_orders WHERE id = ?", Number(id));
  if (!o) throw httpError(404, "Order not found");
  if (o.status !== "new" && o.status !== "confirmed") throw httpError(409, o.status === "delivered" ? "A delivered order cannot be changed" : "Put this order back as new before changing it");

  const name = body.customer_name === undefined ? o.customer_name : text(body.customer_name, "the customer's name", { min: 2, max: 80 });
  const phone = body.phone === undefined ? o.phone : cleanPhone(body.phone);
  if (!phone) throw httpError(400, "Please enter a phone number, for example 077 123 4567");
  const address = body.address === undefined ? o.address : text(body.address, "the delivery address", { min: 8, max: 300 });
  const district = body.district === undefined ? o.district : text(body.district, "the town or district", { max: 60 }) || null;
  const note = body.note === undefined ? o.note : text(body.note, "the customer's note", { max: 300 }) || null;
  const staffNote = body.staff_note === undefined ? o.staff_note : text(body.staff_note, "the office note", { max: 300 }) || null;

  const old = await db.all("SELECT variant_id AS product_id, name, unit_price FROM shop_order_lines WHERE order_id = ?", o.id);
  const oldBy = new Map(old.filter((l) => l.product_id !== null).map((l) => [Number(l.product_id), l]));
  let wanted = null;
  if (body.items !== undefined) {
    if (!Array.isArray(body.items) || !body.items.length) throw httpError(400, "An order needs at least one product. To drop the whole order, cancel it instead");
    if (body.items.length > MAX_LINES) throw httpError(400, `An order can have up to ${MAX_LINES} different products`);
    wanted = new Map();
    for (const it of body.items) {
      const pid = Number(it?.product_id), qty = Number(it?.qty);
      if (!Number.isInteger(pid) || pid < 1) throw httpError(400, "One of the lines is not a product");
      if (!Number.isInteger(qty) || qty < 1 || qty > MAX_QTY) throw httpError(400, `Quantities must be whole numbers from 1 to ${MAX_QTY}`);
      const price = it.price === undefined || it.price === null || it.price === "" ? undefined : Number(it.price);
      if (price !== undefined && (!Number.isInteger(price) || price < 0 || price > 1e10)) throw httpError(400, "A price is not valid");
      const prev = wanted.get(pid);
      wanted.set(pid, { qty: (prev?.qty || 0) + qty, price: price ?? prev?.price });
    }
  }

  return withUser(db, user, async (t) => {
    let total = Number(o.total);
    if (wanted) {
      const lines = [];
      total = 0;
      for (const [pid, w] of wanted) {
        if (w.qty > MAX_QTY) throw httpError(400, `Quantities must be whole numbers from 1 to ${MAX_QTY}`);
        const had = oldBy.get(pid);
        let lineName, price;
        if (had) { lineName = had.name; price = w.price ?? Number(had.unit_price); } // an old line keeps its name and price
        else {
          const p = await t.get("SELECT v.id, v.price, v.label, i.name FROM shop_variants v JOIN shop_items i ON i.id = v.item_id WHERE v.id = ? AND i.active AND v.price IS NOT NULL", pid);
          if (!p) throw httpError(409, "One of the products is not available any more");
          lineName = p.label ? `${p.name} (${p.label})` : p.name; price = w.price ?? Number(p.price);
        }
        lines.push({ pid, lineName, price, qty: w.qty });
        total += price * w.qty;
      }
      await t.run("DELETE FROM shop_order_lines WHERE order_id = ?", o.id);
      for (const l of lines) await t.run("INSERT INTO shop_order_lines (order_id, variant_id, name, unit_price, qty) VALUES (?,?,?,?,?)", o.id, l.pid, l.lineName, l.price, l.qty);
    }
    await t.run("UPDATE shop_orders SET customer_name = ?, phone = ?, address = ?, district = ?, note = ?, staff_note = ?, total = ?, updated_by = ?, updated_at = now_iso() WHERE id = ?",
      name, phone, address, district, note, staffNote, total, user, o.id);
    return { id: Number(o.id), total };
  });
}

module.exports = { catalog, image, placeOrder, listOrders, withLines, counts, setOrderStatus, editOrder, setImage, removeImage, orderNo, cleanPhone, STATUSES };
