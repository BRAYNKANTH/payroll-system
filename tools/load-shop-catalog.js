// Loads the shop's own catalogue (what wec.lk sells; NOT the distributors' products) from the Excel sheet, with the pictures.
//   node tools/load-shop-catalog.js <folder or database address> [--file=golive/shop-catalog/shop-products.xlsx] [--images=golive/shop-catalog/images]
//                                                                  CHECK ONLY (reads the sheet, changes nothing)
//   node tools/load-shop-catalog.js <folder or database address> --apply --yes-i-have-a-backup
//   --new-only   leave products already in the shop untouched (their costs, prices and pictures are kept); only add the others
//   With no address it uses DATABASE_URL (run it with: node --env-file=.env tools/load-shop-catalog.js ...).
// File: the cleaned CSV ("shop-products final priced.csv", made by tools/prepare-shop-csv.js), or the Excel sheet. Excel: "Products" (first sheet) has one row per product: name, category, description, picture file and COST (Rs). "Sizes and options" (second
// sheet) has one row per size or colour with its own cost; a product that has rows there uses them. The selling price is the cost at the shop's margin
// (60%), rounded up to the next Rs 10, unless a selling price was typed in the sheet. A product with no cost is left out and listed.
// Loading again is safe: a product with the same name is updated, not duplicated, and its sizes keep their numbers so nobody's cart breaks.
const fs = require("fs");
const path = require("path");
const db = require("../db");
const shopcatalog = require("../shopcatalog");
const shop = require("../shop");
const { readXlsx, readCsv } = require("../productimport");

const args = process.argv.slice(2), flag = (f) => args.includes(f);
const opt = (n, d) => { const a = args.find((x) => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const target = args.find((a) => !a.startsWith("--")) || process.env.DATABASE_URL;
const FILE = path.resolve(opt("file", path.join(__dirname, "..", "golive", "shop-catalog", "shop-products final priced.csv")));
const IMAGES = path.resolve(opt("images", path.join(__dirname, "..", "golive", "shop-catalog", "images")));

const s = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const rupees = (v) => { const t = s(v).replace(/,/g, ""); if (t === "") return null; const n = Number(t); return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : NaN; };

(async () => {
  if (!target) { console.log("Give a data folder (for example data/real-preview) or a database address, or set DATABASE_URL."); process.exit(1); }
  if (!fs.existsSync(FILE)) { console.log(`The sheet was not found: ${FILE}`); process.exit(1); }
  const d = await db.open(target);
  const margin = Number((await db.getSettings(d)).shop_margin) || 60;
  const problems = [], missing = [], items = [];
  // Descriptions were written once from the pictures (catalog.json); they are matched by the original picture file.
  const desc = new Map();
  try { for (const r of JSON.parse(fs.readFileSync(path.join(path.dirname(FILE), "catalog.json"), "utf8"))) desc.set(String(r.orig).toLowerCase(), r.desc); } catch { /* no descriptions */ }
  if (/\.csv$/i.test(FILE)) {
    // Columns: picture file, original picture file, product name, size / colour, category, COST (Rs), SELLING PRICE (Rs). One row per choice.
    const by = new Map();
    for (const [n, r] of readCsv(fs.readFileSync(FILE, "utf8")).slice(1).entries()) {
      const name = s(r[2]); if (!name) continue;
      const cost = rupees(r[5]), price = rupees(r[6]);
      if (Number.isNaN(cost) || Number.isNaN(price)) { problems.push(`row ${n + 2} (${name}): the cost or the price is not a number`); continue; }
      const k = name.toLowerCase();
      if (!by.has(k)) by.set(k, { name, category: s(r[4]) || "Other", description: desc.get(s(r[1]).toLowerCase()) || "", file: /\.(jpe?g|png|webp)$/i.test(s(r[0])) ? s(r[0]) : "", variants: [] });
      by.get(k).variants.push({ label: s(r[3]), cost, price: price || undefined });
    }
    items.push(...by.values());
  } else {
    const buf = fs.readFileSync(FILE);
    const prod = readXlsx(buf, 0).slice(1), opts = readXlsx(buf, 1).slice(1);
    const choices = new Map();
    for (const r of opts) {
      const name = s(r[0]); if (!name) continue;
      const label = s(r[1]), cost = rupees(r[2]), price = rupees(r[3]);
      if (!label && cost === null) continue;
      if (cost === null && !price) continue;
      if (Number.isNaN(cost) || Number.isNaN(price)) { problems.push(`${name} / ${label}: the cost or the price is not a number`); continue; }
      if (!choices.has(name.toLowerCase())) choices.set(name.toLowerCase(), []);
      choices.get(name.toLowerCase()).push({ label, cost, price: price || undefined });
    }
    for (const r of prod) {
      const name = s(r[3]); if (!name) continue;
      const cost = rupees(r[7]), typed = rupees(r[8]);
      if (Number.isNaN(cost) || Number.isNaN(typed)) { problems.push(`${name}: the cost or the price is not a number`); continue; }
      let variants = choices.get(name.toLowerCase());
      if (!variants?.length) variants = cost ? [{ label: "", cost, price: typed || undefined }] : [];
      if (!variants.length) { missing.push(name); continue; }
      items.push({ name, category: s(r[4]) || "Other", description: s(r[5]), file: /\.(jpe?g|png|webp)$/i.test(s(r[2])) ? s(r[2]) : "", variants });
    }
  }
  if (flag("--new-only")) {
    const have = new Set((await d.all("SELECT lower(name) AS k FROM shop_items")).map((r) => r.k));
    const skipped = items.filter((it) => have.has(it.name.toLowerCase()));
    for (const it of skipped) items.splice(items.indexOf(it), 1);
    if (skipped.length) console.log(`Already in the shop, left as they are: ${skipped.length}`);
    if (!items.length) { console.log("Nothing new to add."); await d.close(); return; }
  }
  console.log(`File: ${FILE}
Margin: ${margin}%   Products: ${items.length}   (a choice with no cost yet is saved with no price and is not sold until the admin prices it)`);
  for (const it of items) {
    const v = it.variants.map((x) => (x.cost || x.price ? `${x.label || "price"} Rs ${((x.cost || 0) / 100).toLocaleString("en-US")} -> Rs ${((x.price || shopcatalog.sellingPrice(x.cost, margin)) / 100).toLocaleString("en-US")}` : `${x.label || "price"} NO PRICE YET`)).join("; ");
    const pic = it.file && fs.existsSync(path.join(IMAGES, it.file)) ? "photo" : it.file ? "PHOTO FILE MISSING" : "no photo";
    if (pic === "PHOTO FILE MISSING") problems.push(`${it.name}: the picture ${it.file} is not in ${IMAGES}`);
    console.log(`  ${it.name} [${it.category}] ${v}  (${pic})`);
  }
  if (missing.length) console.log("\nNo cost yet, so not loaded:\n" + missing.map((m) => "  - " + m).join("\n"));
  if (!items.length) problems.push("No product was found in the file.");
  if (problems.length) { console.log("\nNOT READY:\n" + problems.map((p) => "  - " + p).join("\n")); await d.close(); process.exit(1); }
  if (!flag("--apply")) { console.log("\nCHECK ONLY. Nothing was changed. Run again with --apply --yes-i-have-a-backup to load it."); await d.close(); return; }
  if (!flag("--yes-i-have-a-backup")) { console.log("\nStopped: add --yes-i-have-a-backup to confirm you took a backup first."); await d.close(); process.exit(1); }
  const done = await shopcatalog.load(d, items, "catalogue-load");
  let pics = 0;
  for (const it of items) {
    const id = done.items.find((x) => x.name.toLowerCase() === it.name.toLowerCase())?.id;
    if (!id || !it.file) continue;
    const data = fs.readFileSync(path.join(IMAGES, it.file)).toString("base64");
    await shop.setImage(d, id, { data }, "catalogue-load"); pics++;
  }
  console.log(`\nLoaded: ${done.created} new, ${done.updated} updated, ${pics} pictures.`);
  await d.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
