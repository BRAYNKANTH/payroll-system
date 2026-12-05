// One-off fix: the shop's selling prices were first worked out as cost / (1 - 60%) (cost x 2.5). The owner meant "cost plus 60%" (cost x 1.6).
// This moves every price that is still the old automatic one to the new rule. A price someone typed by hand (different from the old rule) is left alone.
//   node tools/reprice-shop.js <folder or database address>                              CHECK ONLY: lists what would change
//   node tools/reprice-shop.js <folder or database address> --apply --yes-i-have-a-backup
const db = require("../db");
const { sellingPrice } = require("../shopcatalog");
const args = process.argv.slice(2), flag = (f) => args.includes(f);
const target = args.find((a) => !a.startsWith("--")) || process.env.DATABASE_URL;
const oldPrice = (cost, pct) => { const m = Math.round(pct * 10); return Math.ceil(Math.ceil((cost * 1000) / (1000 - m)) / 1000) * 1000; };
const rs = (c) => "Rs " + (c / 100).toLocaleString("en-US");
(async () => {
  if (!target) { console.log("Give a data folder or a database address, or set DATABASE_URL."); process.exit(1); }
  const d = await db.open(target);
  const pct = Number((await db.getSettings(d)).shop_margin) || 60;
  const rows = await d.all(`SELECT v.id, v.label, v.cost, v.price, i.name FROM shop_variants v JOIN shop_items i ON i.id = v.item_id WHERE v.cost IS NOT NULL AND v.cost > 0 ORDER BY i.name, v.position`);
  const change = [], kept = [];
  for (const r of rows) {
    const cost = Number(r.cost), price = r.price === null ? null : Number(r.price), now = sellingPrice(cost, pct);
    const tag = `${r.name}${r.label ? ` (${r.label})` : ""}`;
    if (price === now) continue;
    if (price === null || price === oldPrice(cost, pct)) change.push({ id: r.id, tag, cost, from: price, to: now });
    else kept.push(`${tag}: cost ${rs(cost)}, price ${rs(price)} was typed by hand, left as it is`);
  }
  console.log(`Margin: ${pct}% on top of the cost.  Prices to change: ${change.length}.  Left alone: ${kept.length}.`);
  for (const c of change) console.log(`  ${c.tag}: cost ${rs(c.cost)}  ${c.from === null ? "no price" : rs(c.from)} -> ${rs(c.to)}`);
  kept.forEach((k) => console.log("  KEPT " + k));
  if (!flag("--apply")) { console.log("\nCHECK ONLY. Nothing was changed. Add --apply --yes-i-have-a-backup to change the prices."); await d.close(); return; }
  if (!flag("--yes-i-have-a-backup")) { console.log("\nStopped: add --yes-i-have-a-backup to confirm you took a backup first."); await d.close(); process.exit(1); }
  await db.withUser(d, "price-fix", async (t) => { for (const c of change) await t.run("UPDATE shop_variants SET price = ? WHERE id = ?", c.to, c.id); });
  console.log(`\nChanged ${change.length} prices.`);
  await d.close();
})().catch((e) => { console.error(e.message); process.exit(1); });
