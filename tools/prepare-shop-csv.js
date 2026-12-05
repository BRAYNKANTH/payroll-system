// One-off: turns the owner's hand-edited "shop-products final.csv" into a clean file the loader can read, with the selling price worked out at the
// shop's margin (the cost plus 60% of the cost, up to the next Rs 10). Rows without a cost keep an empty price (the admin prices them later).
//   node tools/prepare-shop-csv.js
const fs = require("fs");
const path = require("path");
const { readCsv } = require("../productimport");
const { sellingPrice } = require("../shopcatalog");
const DIR = path.join(__dirname, "..", "golive", "shop-catalog");
const rows = readCsv(fs.readFileSync(path.join(DIR, "shop-products final.csv"), "utf8")).slice(1);
const s = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
// Costs typed as text in the owner's file, read by hand: product -> [[choice, cost]]
const TEXT_COSTS = {
  "magic expandable garden hose": [["50 ft (15 m)", ""], ["100 ft (30 m)", "1100"]],
  "mini non-stick frying pan set (3 pcs)": [["12 cm", "495"], ["14 cm", "555"], ["16 cm", "625"]],
};
const out = [["Picture file (new name)", "Original picture file", "Product name", "Size / colour", "Category", "COST (Rs)", "SELLING PRICE (Rs) = cost + 60%"]];
const notes = [];
for (const r of rows) {
  const name = s(r[2]); if (!name) continue;
  const pic = /\.(jpe?g|png|webp)$/i.test(s(r[0])) ? s(r[0]) : "";
  const list = TEXT_COSTS[name.toLowerCase()] || [[s(r[3]), s(r[5]).replace(/,/g, "")]];
  if (TEXT_COSTS[name.toLowerCase()]) notes.push(`${name}: choices read from "${s(r[5])}"`);
  for (const [label, c] of list) {
    const cost = c === "" ? null : Number(c);
    if (c !== "" && !(cost >= 0)) throw new Error(`${name}: the cost "${c}" is not a number`);
    out.push([pic, s(r[1]), name, label, s(r[4]), cost ?? "", cost ? sellingPrice(Math.round(cost * 100), 60) / 100 : ""]);
  }
}
const q = (v) => `"${String(v).replace(/"/g, '""')}"`;
fs.writeFileSync(path.join(DIR, "shop-products final priced.csv"), "﻿" + out.map((r) => r.map(q).join(",")).join("\r\n") + "\r\n");
console.log(`${out.length - 1} rows written. ${out.slice(1).filter((r) => r[5] === "").length} have no cost yet.`);
notes.forEach((n) => console.log("  - " + n));
