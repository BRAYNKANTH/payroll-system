// The shop's own catalogue (what wec.lk sells), managed by the admin. It is a separate list from the products the distributors sell in the payroll
// system: nothing here appears in the payroll and nothing there appears in the shop.
//
// An item has a name, a category, a short description, a picture, and one or more variants. A variant is one thing a customer can buy: a size or a
// colour with its own price, or just the item itself (an empty label) when there is no choice. Money is whole cents.
//
//   sellingPrice(cost, margin)   the cost plus the margin on top of it, rounded UP to the next Rs 10. At 60% the price is cost x 1.6.
//   list / save / remove         the admin's page
//   load                         bulk insert: many items at once (from the Excel sheet), updating an item of the same name
const { withUser, getSettings, httpError } = require("./db");

const MAX_VARIANTS = 20;

// Whole cents in, whole cents out. Integer maths only, so 1,000 at 60% is exactly 2,500 and never 2,500.0000000001.
function sellingPrice(costCents, marginPct = 60) {
  const cost = Math.round(Number(costCents));
  const m = Math.round(Number(marginPct) * 10); // tenths of a percent
  if (!(cost > 0) || !(m >= 0 && m <= 10000)) throw httpError(400, "A cost and a margin of 0 to 1000% are needed to work out a price");
  const exact = Math.ceil((cost * (1000 + m)) / 1000);
  return Math.ceil(exact / 1000) * 1000; // up to the next Rs 10
}

const text = (raw, label, { min = 0, max }) => {
  const v = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (v.length < min) throw httpError(400, `Please enter ${label}`);
  if (v.length > max) throw httpError(400, `${label[0].toUpperCase()}${label.slice(1)} is too long (up to ${max} characters)`);
  return v;
};
const cents = (raw, label, { required = false } = {}) => {
  if (raw === undefined || raw === null || raw === "") { if (required) throw httpError(400, `Please enter ${label}`); return null; }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 1e11) throw httpError(400, `${label[0].toUpperCase()}${label.slice(1)} is not valid`);
  return n;
};

async function margin(db) { return Number((await getSettings(db)).shop_margin) || 60; }

function cleanVariants(raw, m) {
  if (!Array.isArray(raw) || !raw.length) throw httpError(400, "Add at least one price");
  if (raw.length > MAX_VARIANTS) throw httpError(400, `An item can have up to ${MAX_VARIANTS} sizes or colours`);
  const seen = new Set(), out = [];
  raw.forEach((v, i) => {
    const label = text(v?.label, "the size or colour", { max: 40 });
    const key = label.toLowerCase();
    if (seen.has(key)) throw httpError(400, `"${label || "(no label)"}" is listed twice`);
    seen.add(key);
    const cost = cents(v?.cost, "the cost");
    let price = cents(v?.price, "the selling price");
    if (!price && cost) price = sellingPrice(cost, m); // no price typed: use the margin rule
    // No cost and no price yet is allowed: the item is saved but is not sold in the shop until a price is added.
    out.push({ id: v?.id ? Number(v.id) : null, label, cost, price: price > 0 ? price : null, position: i });
  });
  if (out.length > 1 && out.some((v) => !v.label)) throw httpError(400, "When there is more than one choice, each needs a size or colour name");
  return out;
}

// What the admin sees: every item, with its variants, costs and whether it has a picture.
async function list(db) {
  const items = await db.all(`SELECT i.*, (m.item_id IS NOT NULL) AS has_image FROM shop_items i LEFT JOIN shop_item_images m ON m.item_id = i.id ORDER BY i.position, lower(i.name)`);
  const vars = await db.all("SELECT id, item_id, label, cost, price, position FROM shop_variants ORDER BY position, id");
  const by = new Map();
  for (const v of vars) { const k = String(v.item_id); if (!by.has(k)) by.set(k, []); by.get(k).push({ id: Number(v.id), label: v.label, cost: v.cost === null ? null : Number(v.cost), price: v.price === null ? null : Number(v.price) }); }
  return { margin: await margin(db), items: items.map((i) => ({ id: Number(i.id), name: i.name, category: i.category, option_name: i.option_name || "", description: i.description || "", active: !!i.active, has_image: !!i.has_image, variants: by.get(String(i.id)) || [] })) };
}

// Create (no id) or change an item and replace its variants. A variant keeps its id when it is sent back with it, so a customer's cart stays valid.
async function save(db, id, body, user) {
  const m = await margin(db);
  const name = text(body.name, "the product name", { min: 2, max: 120 });
  const category = text(body.category, "the category", { max: 40 }) || "Other";
  const optionName = text(body.option_name, "what the choices are called", { max: 30 }) || null; // "Size", "Colour", "Length" ... shown above the choices
  const description = text(body.description, "the description", { max: 400 }) || null;
  const active = body.active === undefined ? true : !!body.active;
  const variants = cleanVariants(body.variants, m);
  try {
    return await withUser(db, user, async (t) => {
      let itemId = id ? Number(id) : null;
      if (itemId) {
        const had = await t.get("SELECT id FROM shop_items WHERE id = ?", itemId);
        if (!had) throw httpError(404, "Product not found");
        await t.run("UPDATE shop_items SET name = ?, category = ?, description = ?, active = ?, option_name = ?, updated_at = now_iso() WHERE id = ?", name, category, description, active, optionName, itemId);
      } else {
        itemId = Number((await t.get("INSERT INTO shop_items (name, category, description, active, option_name) VALUES (?,?,?,?,?) RETURNING id", name, category, description, active, optionName)).id);
      }
      const old = await t.all("SELECT id FROM shop_variants WHERE item_id = ?", itemId);
      const keep = new Set(variants.filter((v) => v.id).map((v) => v.id));
      for (const o of old) if (!keep.has(Number(o.id))) await t.run("DELETE FROM shop_variants WHERE id = ?", o.id);
      for (const v of variants) {
        if (v.id && old.some((o) => Number(o.id) === v.id)) await t.run("UPDATE shop_variants SET label = ?, cost = ?, price = ?, position = ? WHERE id = ?", v.label, v.cost, v.price, v.position, v.id);
        else await t.run("INSERT INTO shop_variants (item_id, label, cost, price, position) VALUES (?,?,?,?,?)", itemId, v.label, v.cost, v.price, v.position);
      }
      return { id: itemId };
    });
  } catch (err) {
    if (err.code === "23505") throw httpError(409, "There is already a product with this name, or two choices have the same name");
    throw err;
  }
}

async function remove(db, id, user) {
  const i = await db.get("SELECT id, name FROM shop_items WHERE id = ?", Number(id));
  if (!i) throw httpError(404, "Product not found");
  await withUser(db, user, (t) => t.run("DELETE FROM shop_items WHERE id = ?", i.id)); // its prices and picture go with it; old orders keep their own copy of the name and price
  return { removed: i.name };
}

// Bulk insert. rows: [{ name, category, description, variants: [{ label, cost, price? }] }], money in cents. An item with the same name (any capitals)
// is updated, so the sheet can be loaded again after a correction. Nothing is saved unless every row is valid.
async function load(db, rows, user) {
  if (!Array.isArray(rows) || !rows.length) throw httpError(400, "There are no products to load");
  // One transaction: if any row is wrong, nothing at all is saved.
  return withUser(db, user, async (t) => {
    const m = await margin(t);
    const existing = new Map((await t.all("SELECT id, lower(name) AS k FROM shop_items")).map((r) => [r.k, Number(r.id)]));
    const seen = new Set(), result = { created: 0, updated: 0, items: [] };
    for (const [n, r] of rows.entries()) {
      const name = text(r.name, `the product name (row ${n + 1})`, { min: 2, max: 120 });
      if (seen.has(name.toLowerCase())) throw httpError(400, `"${name}" is in the list twice`);
      seen.add(name.toLowerCase());
      cleanVariants(r.variants, m); // refuse a bad row before anything is written
      const found = existing.get(name.toLowerCase());
      // On a reload keep the ids of choices that already exist, matched by label, so nobody's cart breaks.
      let variants = r.variants;
      if (found) {
        const have = await t.all("SELECT id, label FROM shop_variants WHERE item_id = ?", found);
        variants = variants.map((v) => ({ ...v, id: v.id ?? (Number(have.find((h) => h.label.toLowerCase() === String(v.label || "").trim().toLowerCase())?.id) || undefined) }));
      }
      const saved = await save(t, found || null, { ...r, name, variants }, user);
      result[found ? "updated" : "created"]++;
      result.items.push({ id: saved.id, name });
    }
    return result;
  });
}

module.exports = { sellingPrice, list, save, remove, load, MAX_VARIANTS };
