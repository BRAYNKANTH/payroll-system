// Payroll HTTP server.
//   Local:      npm start                   (PGlite data folder in ./data, or DATABASE_URL for Postgres)
//   Vercel:     api/index.js reuses createHandler(); static files come from /public.
// Binds to 127.0.0.1 locally unless PAYROLL_HOST is set. Cookies get the Secure flag automatically
// whenever the request arrived over HTTPS (or PAYROLL_SECURE_COOKIE=1).
const http = require("http");
const zlib = require("zlib");
const fs = require("fs");
const path = require("path");
const db = require("./db");
const svc = require("./service");
const loans = require("./loans");
const products = require("./products");
const sales = require("./sales");
const handover = require("./handover");
const cashbook = require("./cashbook");
const payments = require("./payments");
const weekstock = require("./weekstock");
const productimport = require("./productimport");
const damage = require("./damage");
const pos = require("./pos");
const team = require("./team");
const exporter = require("./export");
const people = require("./people");
const auth = require("./auth");
const reports = require("./reports");
const portal = require("./portal");
const shop = require("./shop");
const shopcatalog = require("./shopcatalog");
const customers = require("./customers");

const PUBLIC = path.join(__dirname, "public");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".png": "image/png", ".woff2": "font/woff2", ".ico": "image/x-icon", ".json": "application/json" };
const BASE_HEADERS = { "X-Content-Type-Options": "nosniff", "Referrer-Policy": "same-origin", "X-Frame-Options": "SAMEORIGIN" };
const APP_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "font-src 'self'; img-src 'self' data:; frame-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'";
// Stock is managed only by a hub's own coacher: returns that hub, or refuses (the office and everyone else only look).
const coacherOnly = (user) => { if (user.hub) return user.hub; if (user.role === "admin") return undefined; throw svc.httpError(403, "Stock is managed by each hub's coacher"); }; // the admin may act in any hub
const REPORT_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; img-src data:; base-uri 'none'";
const recovery = require("./recovery");

// Text answers are sent gzip-compressed when the browser accepts it (a 500 KB list becomes about 50 KB). Vercel and most hosts compress for us,
// so this is skipped there; it matters on a plain Node host. Files that are already compressed (PDF, Excel, images, fonts) are left alone.
const COMPRESSIBLE = /^(application\/json|application\/javascript|application\/manifest|text\/|image\/svg)/;
const SKIP_COMPRESSION = !!process.env.VERCEL || process.env.PAYROLL_NO_GZIP === "1";
function send(res, status, body, type = "application/json; charset=utf-8", extra = {}) {
  const headers = { "Content-Type": type, "Cache-Control": "no-store", ...BASE_HEADERS, ...extra };
  const raw = typeof body === "string" || Buffer.isBuffer(body);
  const data = type.startsWith("application/json") && !raw ? JSON.stringify(body) : body;
  const accepts = db.requestContext.getStore()?.enc || "";
  if (!SKIP_COMPRESSION && /\bgzip\b/.test(accepts) && COMPRESSIBLE.test(type) && !headers["Content-Encoding"] && data != null && Buffer.byteLength(data) > 1024) {
    return zlib.gzip(data, { level: 5 }, (err, z) => {
      if (err) { res.writeHead(status, headers); return res.end(data); }
      res.writeHead(status, { ...headers, "Content-Encoding": "gzip", Vary: "Accept-Encoding" });
      res.end(z);
    });
  }
  res.writeHead(status, headers);
  res.end(data);
}

async function readJson(req) {
  if (req.body !== undefined) return typeof req.body === "object" && req.body ? req.body : JSON.parse(req.body || "{}"); // pre-parsed by host
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 5_000_000) throw svc.httpError(413, "Request too large");
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw svc.httpError(400, "Invalid JSON"); }
}

function cookie(req, name) {
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(req.headers.cookie || "");
  return m ? m[1] : null;
}
const isHttps = (req) => process.env.PAYROLL_SECURE_COOKIE === "1" || req.headers["x-forwarded-proto"] === "https" || !!req.socket?.encrypted;
function sessionCookie(req, token, maxAge) {
  return `sid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${isHttps(req) ? "; Secure" : ""}`;
}

// Two pages share this site: the public shop (shop.html) and the staff system (app.html). The shop lives at /shop and below. The home address / shows
// the shop to a visitor and the system to someone who is signed in (they carry the sid cookie); /login and every other address open the system.
// A customer's session cookie. A longer life than a staff one (30 days), the same flags.
function customerCookie(req, token, maxAge) {
  return `csid=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${isHttps(req) ? "; Secure" : ""}`;
}

function serveStatic(req, res, pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, "Bad request", "text/plain"); }
  if (rel === "/") rel = cookie(req, "sid") ? "/app.html" : "/shop.html";
  else if (rel === "/shop" || rel.startsWith("/shop/")) rel = "/shop.html";
  else if (!path.extname(rel)) rel = "/app.html"; // the system's own pages
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, "Forbidden", "text/plain");
  fs.stat(file, (serr, st) => {
    if (serr || !st.isFile()) return send(res, 404, "Not found", "text/plain");
    // "no-cache" means: ask again each time, but a 304 (nothing changed) costs almost nothing. The tag comes from the file's size and time.
    const etag = `W/"${st.size.toString(16)}-${Math.round(st.mtimeMs).toString(16)}"`;
    const isPage = rel === "/app.html" || rel === "/shop.html";
    if (!isPage && req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache", ...BASE_HEADERS });
      return res.end();
    }
    fs.readFile(file, (err, data) => {
      if (err) return send(res, 404, "Not found", "text/plain");
      send(res, 200, data, MIME[path.extname(file)] || "application/octet-stream",
        { "Content-Security-Policy": APP_CSP, "Cache-Control": isPage ? "no-store" : "no-cache", ...(isPage ? {} : { ETag: etag }) });
    });
  });
}

// What someone who may not see pay gets from the dashboard: the sales, the shortfalls and who is late with a sheet, never pay.
function hidePay(d) {
  return {
    ...d, pay_hidden: true, last_run_at: null,
    kpis: { ...d.kpis, gross_pay: null, net_pay: null, to_bank: null, manager_balance: null, pending: 0, rejected: 0, calculated: false },
    by_hub: d.by_hub.map((h) => ({ ...h, gross_pay: null, net_pay: null, to_bank: null, manager_balance: null })),
    trend: d.trend.map((t) => ({ period: t.period, business: t.business })),
    exceptions: [],
  };
}

// A stock keeper who is a manager sees which stock the sellers hold, never how much they have sold: that is the sellers' business, not theirs.
const withoutSold = (x) => JSON.parse(JSON.stringify(x, (k, v) => (/^sold/.test(k) ? undefined : v)));
// Those who may not see pay do not receive the pay defaults either.
// A manager may open only the people under them (and themselves). Everyone else is limited by hub, as before.
function assertInTeam(user, employeeId) {
  if (user.teamIds && !user.teamIds.includes(String(employeeId))) throw svc.httpError(403, "That person is not in your team");
}
// Someone who may not see pay gets only the harmless settings (company name, closed days), never a rate, threshold or pay default.
const PUBLIC_SETTINGS = ["company_name", "closed_weekdays"];
const visibleSettings = (user, settings) => (auth.can(user, "view_pay") ? settings
  : { ...Object.fromEntries(PUBLIC_SETTINGS.filter((k) => k in settings).map((k) => [k, settings[k]])), position_defaults: "{}" });

// A hub manager registers and edits their own team without seeing or setting pay: a new person gets the position's usual pay terms
// from Settings, and any pay field sent for someone already there is ignored.
async function staffBody(database, user, body, creating) {
  if (auth.can(user, "view_pay")) return body;
  const out = svc.withoutLockedFields(body); // pay terms, bank details and the target are the admin's alone
  if (creating) {
    let defaults = {};
    try { defaults = JSON.parse((await db.getSettings(database)).position_defaults || "{}")[out.staff_level] || {}; } catch { /* no defaults saved */ }
    for (const k of svc.PAY_FIELDS) if (defaults[k] !== undefined && k !== "opening_balance") out[k] = defaults[k];
    if (out.target === undefined && defaults.target !== undefined) out.target = defaults.target;
  }
  return out;
}

// dbReady: a Database or a promise of one (so a serverless cold start can begin connecting immediately).
function createHandler(dbReady) {
  let database;
  const customerOf = (req) => customers.fromToken(database, cookie(req, "csid"));
  const needCustomer = async (req) => { const c = await customerOf(req); if (!c) throw svc.httpError(401, "Please sign in to your account"); return c; };
  const routes = [
    ["GET", /^\/api\/health$/, null, async () => ({ ok: true, db: !!(await database.get("SELECT 1 AS ok")).ok, schema: db.SCHEMA_VERSION })],
    ["GET", /^\/api\/auth\/state$/, null, async ({ user }) => {
      const settings = await db.getSettings(database);
      const out = { needs_setup: !(await auth.hasUsers(database)), user, company_name: settings.company_name };
      // Everything the shell needs to draw itself, so start-up is one round trip instead of three.
      if (user && (auth.can(user, "read") || auth.can(user, "read_team"))) {
        out.hubs = await svc.listEntries(database, "hubs", { hub: user.hub || undefined });
        out.settings = visibleSettings(user, settings);
      }
      return out;
    }],
    ["POST", /^\/api\/auth\/setup$/, null, async ({ body, req, res }) => {
      const s = await auth.setup(database, body);
      res.setHeader("Set-Cookie", sessionCookie(req, s.token, s.maxAge));
      return { user: s.user };
    }],
    ["POST", /^\/api\/auth\/login$/, null, async ({ body, req, res }) => {
      const s = await auth.login(database, body.username, body.password);
      res.setHeader("Set-Cookie", sessionCookie(req, s.token, s.maxAge));
      return { user: s.user };
    }],
    ["POST", /^\/api\/auth\/logout$/, null, async ({ req, res }) => {
      await auth.logout(database, cookie(req, "sid"));
      res.setHeader("Set-Cookie", sessionCookie(req, "", 0));
      return { ok: true };
    }],
    ["POST", /^\/api\/auth\/password$/, "auth", ({ user, body }) => auth.changeOwnPassword(database, user, body)],

    // The public shop: no sign-in. What customers see (products and prices), a product photo, and placing an order.
    ["GET", /^\/api\/shop\/catalog$/, null, () => shop.catalog(database)],
    ["GET", /^\/api\/shop\/image\/(\d+)$/, null, ({ m }) => shop.image(database, m[1])],
    // A customer's own account: separate from the staff logins (own table, own cookie "csid", no permissions).
    ["GET", /^\/api\/shop\/me$/, null, async ({ req }) => ({ customer: await customerOf(req) })],
    ["POST", /^\/api\/shop\/register$/, null, async ({ body, req, res }) => {
      const s = await customers.register(database, body);
      res.setHeader("Set-Cookie", customerCookie(req, s.token, s.maxAge));
      return { customer: s.customer };
    }],
    ["POST", /^\/api\/shop\/login$/, null, async ({ body, req, res }) => {
      const s = await customers.login(database, body);
      res.setHeader("Set-Cookie", customerCookie(req, s.token, s.maxAge));
      return { customer: s.customer };
    }],
    ["POST", /^\/api\/shop\/logout$/, null, async ({ req, res }) => {
      await customers.logout(database, cookie(req, "csid"));
      res.setHeader("Set-Cookie", customerCookie(req, "", 0));
      return { ok: true };
    }],
    ["PUT", /^\/api\/shop\/me$/, null, async ({ req, body }) => ({ customer: await customers.update(database, await needCustomer(req), body) })],
    ["POST", /^\/api\/shop\/me\/password$/, null, async ({ req, body }) => customers.changePassword(database, await needCustomer(req), body)],
    ["GET", /^\/api\/shop\/my\/orders$/, null, async ({ req }) => customers.myOrders(database, await needCustomer(req))],
    ["POST", /^\/api\/shop\/my\/orders\/(\d+)\/cancel$/, null, async ({ req, m }) => customers.cancelOrder(database, await needCustomer(req), m[1])],
    ["POST", /^\/api\/shop\/orders$/, null, async ({ body, req }) => {
      const me = await customerOf(req);
      const made = await shop.placeOrder(database, body, me?.id ?? null);
      if (me) await customers.rememberAddress(database, me, body).catch(() => {}); // a failure here must not lose the order
      return made;
    }],
    // The office works through the orders, and gives products a photo and a description for the shop.
    ["GET", /^\/api\/orders\/counts$/, "manage_orders", () => shop.counts(database)],
    ["GET", /^\/api\/orders$/, "manage_orders", ({ q }) => shop.listOrders(database, { status: q.get("status") || undefined, limit: q.get("limit") })],
    ["PUT", /^\/api\/orders\/(\d+)\/edit$/, "manage_orders", ({ user, body, m }) => shop.editOrder(database, m[1], body, user.username)],
    ["PUT", /^\/api\/orders\/(\d+)$/, "manage_orders", ({ user, body, m }) => shop.setOrderStatus(database, m[1], body, user.username)],
    // The shop's own catalogue (not the distributors' products): its items, their sizes and colours with prices, and their pictures.
    ["GET", /^\/api\/shop-items$/, "manage_orders", () => shopcatalog.list(database)],
    ["POST", /^\/api\/shop-items$/, "manage_orders", ({ user, body }) => shopcatalog.save(database, null, body, user.username)],
    ["PUT", /^\/api\/shop-items\/(\d+)$/, "manage_orders", ({ user, body, m }) => shopcatalog.save(database, m[1], body, user.username)],
    ["DELETE", /^\/api\/shop-items\/(\d+)$/, "manage_orders", ({ user, m }) => shopcatalog.remove(database, m[1], user.username)],
    ["PUT", /^\/api\/shop-items\/(\d+)\/image$/, "manage_orders", ({ user, body, m }) => shop.setImage(database, m[1], body, user.username)],
    ["DELETE", /^\/api\/shop-items\/(\d+)\/image$/, "manage_orders", ({ user, m }) => shop.removeImage(database, m[1], user.username)],

    // Staff portal: a signed-in distributor, supervisor or group manager sees only their own figures.
    ["GET", /^\/api\/me\/portal$/, "self", ({ user, q }) => portal.summary(database, user, q.get("period") || new Date().toISOString().slice(0, 7))],
    ["GET", /^\/api\/me\/payslip\/(\d{4}-\d{2})\/data$/, "self", ({ user, m }) => portal.payslipData(database, user, m[1])],
    ["GET", /^\/api\/me\/payslip\/(\d{4}-\d{2})$/, "self", async ({ user, m }) => ({ html: await portal.payslip(database, user, m[1]) })],
    ["GET", /^\/api\/me\/report\.pdf$/, "self", async ({ user, q }) => {
      const f = exporter.personReportPdf(await portal.summary(database, user, q.get("period") || new Date().toISOString().slice(0, 7)), { canPay: true, company: (await db.getSettings(database)).company_name || "" });
      return { download: f.data, type: f.type, filename: f.filename };
    }],
    // One person's report: the admin sees pay; a hub manager sees sales only, and only their own hub.
    ["GET", /^\/api\/staff\/([\w.-]+)\/report\.pdf$/, ["read", "read_team"], async ({ m, user, q }) => {
      assertInTeam(user, m[1]);
      // the report lists a person's sales day by day, so a manager may print their own only
      if (!auth.can(user, "read") && String(m[1]) !== String(user.employee_id)) throw svc.httpError(403, "You can print your own report only");
      const d = await portal.forEmployee(database, m[1], q.get("period") || new Date().toISOString().slice(0, 7), user.hub);
      const f = exporter.personReportPdf(d, { canPay: auth.can(user, "view_pay"), company: (await db.getSettings(database)).company_name || "" });
      return { download: f.data, type: f.type, filename: f.filename };
    }],
    // Selling like a till: the seller's own screen (their stock, today's sales, the end-of-day cash).
    ["GET", /^\/api\/me\/pos$/, "self", ({ user }) => pos.state(database, user)],
    ["POST", /^\/api\/me\/pos\/sell$/, "self", ({ user, body }) => pos.sell(database, user, body)],
    ["POST", /^\/api\/me\/pos\/bill$/, "self", ({ user, body }) => pos.sellMany(database, user, body)],
    ["DELETE", /^\/api\/me\/pos\/sale\/(\d+)$/, "self", ({ user, m }) => pos.undo(database, user, m[1])],
    ["POST", /^\/api\/me\/pos\/day$/, "self", ({ user, body }) => pos.endOfDay(database, user, body)],
    // The office gives each seller their stock for the day.
    // The office sends stock to a hub (admin); a coacher or stock keeper sees what their own hub holds.
    ["GET", /^\/api\/hub-stock$/, "stock", ({ user, q }) => pos.hubSupply(database, { hub: user.hub || q.get("hub") || undefined })],
    ["GET", /^\/api\/stock-overview$/, "stock", ({ user, q }) => pos.stockOverview(database, { hub: user.hub || q.get("hub"), date: q.get("date"), from: q.get("from") || undefined, to: q.get("to") || undefined })
      .then((r) => (auth.can(user, "read") ? r : withoutSold(r)))],
    ["POST", /^\/api\/hub-stock$/, "manage_products", ({ user, body }) => pos.giveToHub(database, user, body)],
    ["DELETE", /^\/api\/hub-stock\/(\d+)$/, "manage_products", ({ user, m }) => pos.takeFromHub(database, user, m[1])],
    // Correct a delivery to a hub (pieces, day, note) without taking it back and sending it again.
    ["PUT", /^\/api\/hub-stock\/(\d+)$/, "manage_products", ({ user, m, body }) => pos.editHubIssue(database, user, m[1], body)],
    // Damaged stock: the admin records the office's, the hub's coacher records a hub's and a seller's.
    ["GET", /^\/api\/damaged$/, ["read", "stock"], ({ user, q }) => damage.list(database, user, { period: q.get("period") || undefined, hub: q.get("hub") || undefined })],
    ["GET", /^\/api\/damaged\/held$/, ["stock", "manage_products"], ({ user, q }) => damage.held(database, user, { kind: q.get("kind"), hub: q.get("hub") || undefined, employee_id: q.get("employee_id") || undefined, date: q.get("date") || undefined })],
    ["POST", /^\/api\/damaged$/, ["stock", "manage_products"], ({ user, body }) => damage.record(database, user, body)],
    ["PUT", /^\/api\/damaged\/(\d+)$/, ["stock", "manage_products"], ({ user, body, m }) => damage.edit(database, user, m[1], body)],
    ["DELETE", /^\/api\/damaged\/(\d+)$/, ["stock", "manage_products"], ({ user, m }) => damage.remove(database, user, m[1])],
    ["GET", /^\/api\/stock-issues$/, "stock", ({ user, q }) => pos.morning(database, { date: q.get("date") || undefined, hub: user.hub || q.get("hub") || undefined })
      .then((r) => (auth.can(user, "read") ? r : withoutSold(r)))],
    // Stock is managed only by the hub's own coacher: giving it out, taking it back and counting it. The office sends stock to hubs and looks at the rest.
    ["POST", /^\/api\/stock-issues\/bulk$/, "stock", ({ user, body }) => pos.giveMany(database, user, body, coacherOnly(user))],
    ["POST", /^\/api\/stock-issues$/, "stock", ({ user, body }) => pos.give(database, user, body, coacherOnly(user))],
    ["PUT", /^\/api\/stock-issues\/(\d+)$/, "stock", ({ user, body, m }) => pos.editIssue(database, user, m[1], body, coacherOnly(user))],
    ["PUT", /^\/api\/stock-returns\/(\d+)$/, "stock", ({ user, body, m }) => pos.editReturn(database, user, m[1], body, coacherOnly(user))],
    ["POST", /^\/api\/stock-returns$/, "stock", ({ user, body }) => pos.returnMany(database, user, body, coacherOnly(user))],
    ["DELETE", /^\/api\/stock-returns\/(\d+)$/, "stock", ({ user, m }) => pos.removeReturn(database, user, m[1], coacherOnly(user))],
    ["DELETE", /^\/api\/stock-issues\/(\d+)$/, "stock", ({ user, m }) => pos.takeBack(database, user, m[1], coacherOnly(user))],
    // Cash handover: the coacher hands the day's cash to the office (at least 90% of the day's sales); the admin approves it.
    ["GET", /^\/api\/handovers\/day$/, "read", ({ user, q }) => handover.day(database, { date: q.get("date") || undefined, hub: user.hub || q.get("hub") || undefined })],
    ["GET", /^\/api\/handovers$/, "read", ({ user, q }) => handover.list(database, { hub: user.hub || q.get("hub") || undefined, status: q.get("status") || undefined, limit: q.get("limit") })],
    ["POST", /^\/api\/handovers$/, "enter_data", ({ user, body }) => handover.submit(database, user, body)],
    ["POST", /^\/api\/handovers\/(\d+)\/verify$/, "approve_cash", ({ user, m, body }) => handover.verify(database, user, m[1], body)],
    // The hub's cash book: cash in (from the daily sheets), what the coacher spent or paid out, the handovers, and the cash in hand.
    ["GET", /^\/api\/cashbook$/, "read", ({ user, q }) => cashbook.summary(database, { period: q.get("period") || new Date().toISOString().slice(0, 7), hub: user.hub || q.get("hub") || undefined })],
    ["POST", /^\/api\/cashbook$/, "enter_data", ({ user, body }) => cashbook.add(database, user, body)],
    ["PUT", /^\/api\/cashbook\/(\d+)$/, "enter_data", ({ user, body, m }) => cashbook.edit(database, user, m[1], body)],
    ["DELETE", /^\/api\/cashbook\/(\d+)$/, "enter_data", ({ user, m }) => cashbook.remove(database, user, m[1])],
    // The hub's weekly stock sheet: opening, what was received each weekday, sold, expected and counted (Monday to Sunday).
    ["GET", /^\/api\/week-stock$/, ["read", "stock"], ({ user, q }) => weekstock.week(database, { hub: user.hub || q.get("hub") || "", date: q.get("date") || undefined })],
    ["POST", /^\/api\/week-stock\/counts$/, "stock", ({ user, body }) => weekstock.saveCounts(database, (coacherOnly(user), user), body)],
    // The coacher (own hub) or the admin (any hub) enters a seller's bill by product, for a seller who cannot use the till; the stock and product reports follow.
    ["GET", /^\/api\/hub-bill$/, "enter_data", ({ user, q }) => pos.billState(database, user, { employee_id: q.get("employee_id") || undefined, date: q.get("date") || undefined, hub: q.get("hub") || undefined })],
    ["POST", /^\/api\/hub-bill$/, "enter_data", ({ user, body }) => pos.billFor(database, user, body)],
    ["DELETE", /^\/api\/hub-bill\/lines\/(\d+)$/, "enter_data", ({ user, m }) => pos.removeBillLine(database, user, m[1])],
    ["POST", /^\/api\/me\/sales$/, "self", ({ user, body }) => sales.addSale(database, user, body)],
    ["DELETE", /^\/api\/me\/sales\/(\d{4}-\d{2}-\d{2})$/, "self", ({ user, m }) => sales.removeSale(database, user, m[1])],
    ["GET", /^\/api\/me\/documents$/, "self", ({ user }) => portal.listDocuments(database, user)],
    ["POST", /^\/api\/me\/documents$/, "self", ({ user, body }) => portal.addDocument(database, user, body)],
    ["GET", /^\/api\/me\/documents\/(\d+)$/, "self", async ({ user, m }) => {
      const d = await portal.getDocument(database, user, m[1]);
      return { file: d.buffer, type: d.mime, filename: d.file_name };
    }],

    ["GET", /^\/api\/users$/, "manage_users", () => auth.listUsers(database)],
    ["POST", /^\/api\/users$/, "manage_users", ({ user, body }) => auth.createUser(database, user, body)],
    ["PUT", /^\/api\/users\/([\w.-]+)$/, "manage_users", ({ user, body, m }) => auth.updateUser(database, user, m[1], body)],

    ["GET", /^\/api\/settings$/, ["read", "read_team"], async ({ user }) => visibleSettings(user, await db.getSettings(database))],
    ["PUT", /^\/api\/settings$/, "settings", ({ user, body }) => svc.updateSettings(database, body, user.username)],
    ["GET", /^\/api\/backup$/, "settings", async ({ user }) => {
      const out = await recovery.exportAll(database, { withAudit: true, by: user.username });
      await db.logEvent(database, { user: user.username, table: "backup", key: out.exported_at, action: "download" });
      return { download: JSON.stringify(out), filename: `payroll-backup-${out.exported_at.slice(0, 10)}.json`, type: "application/json; charset=utf-8" };
    }],

    // Getting back from a mistake: put a record back from the audit trail, restore a deleted product, and the backups kept in the database.
    ["POST", /^\/api\/audit\/(\d+)\/restore$/, "settings", ({ user, m }) => recovery.restore(database, user, m[1])],
    ["GET", /^\/api\/deleted-products$/, "manage_products", () => recovery.deletedProducts(database)],
    ["POST", /^\/api\/deleted-products\/(\d+)\/restore$/, "manage_products", ({ user, m }) => recovery.restoreProduct(database, user, m[1])],
    ["GET", /^\/api\/auto-backups$/, "settings", () => recovery.listBackups(database)],
    ["POST", /^\/api\/auto-backups$/, "settings", ({ user }) => recovery.autoBackup(database, "Backup made on request", user.username)],
    ["GET", /^\/api\/auto-backups\/(\d+)\/download$/, "settings", ({ user, m }) => recovery.getBackup(database, m[1])],
    ["POST", /^\/api\/payroll\/(\d{4}-\d{2})\/reopen$/, "finalize", ({ m, user, body }) => svc.reopenPeriod(database, m[1], user.username, body.reason)],

    ["GET", /^\/api\/(hubs|staff)$/, ["read", "read_team"], ({ user, m, q }) =>
      svc.listEntries(database, m[1], { period: q.get("period") || undefined, employee_id: q.get("employee_id") || undefined,
        hub: user.hub || q.get("hub") || undefined, from: q.get("from") || undefined, to: q.get("to") || undefined })
        .then((rows) => (m[1] === "staff" && user.teamIds ? rows.filter((r) => user.teamIds.includes(r.employee_id)) : rows))
        .then((rows) => (m[1] === "staff" && !auth.can(user, "view_pay") ? rows.map(svc.withoutPayFields) : rows))],
    ["GET", /^\/api\/weekly-view$/, "read", ({ user, q }) => svc.weeklyView(database, q.get("period") || "", user.hub || q.get("hub") || undefined)
      .then((rows) => (auth.can(user, "view_pay") ? rows : rows.map((r) => ({ ...r, weeks: r.weeks.map((w) => ({ week_start: w.week_start, week_end: w.week_end, business_total: w.business_total })) })))) ],
    ["GET", /^\/api\/(daily|stock|hubstock)$/, "read", ({ user, m, q }) =>
      svc.listEntries(database, m[1], { period: q.get("period") || undefined, employee_id: q.get("employee_id") || undefined,
        hub: user.hub || q.get("hub") || undefined, from: q.get("from") || undefined, to: q.get("to") || undefined })],
    // Weekly accounts (rent, hub fee, draws) and allowances are pay: the admin's alone. A coacher sees the weekly business on the weekly view.
    ["GET", /^\/api\/(weekly|allowances)$/, "view_pay", ({ user, m, q }) =>
      svc.listEntries(database, m[1], { period: q.get("period") || undefined, employee_id: q.get("employee_id") || undefined,
        hub: user.hub || q.get("hub") || undefined, from: q.get("from") || undefined, to: q.get("to") || undefined })],
    ["POST", /^\/api\/hubs$/, "manage_hubs", ({ user, body }) => svc.createEntry(database, "hubs", body, user.username)],
    ["PUT", /^\/api\/hubs\/([\w-]+)$/, "manage_hubs", ({ user, body, m }) => svc.updateEntry(database, "hubs", m[1], body, user.username)],
    ["POST", /^\/api\/staff$/, ["manage_staff", "manage_team"], async ({ user, body }) => svc.createEntry(database, "staff", await staffBody(database, user, body, true), user.username, user.hub)],
    ["PUT", /^\/api\/staff\/([\w.-]+)$/, ["manage_staff", "manage_team"], async ({ user, body, m }) => svc.updateEntry(database, "staff", m[1], await staffBody(database, user, body, false), user.username, user.hub)],
    ["GET", /^\/api\/staff\/([\w.-]+)\/profile$/, ["read", "read_team"], async ({ m, user }) => {
      assertInTeam(user, m[1]);
      const p = await svc.employeeProfile(database, m[1]);
      if (user.hub && p.staff.hub !== user.hub) throw svc.httpError(403, "Outside your hub");
      if (auth.can(user, "view_pay")) return p;
      // No pay terms, bank details or pay history for those who may not see pay; the team list and the change log carry none either.
      return { ...p, staff: svc.withoutPayFields(p.staff), history: [], security_held: null,
        team: p.team.map(({ employee_id, name, status, target }) => ({ employee_id, name, status, target })), changes: p.changes.map(svc.stripStaffLog) };
    }],
    ["GET", /^\/api\/staff\/([\w.-]+)\/documents$/, ["manage_staff", "manage_team"], ({ m, user }) => svc.listDocuments(database, m[1], user.hub)],
    ["POST", /^\/api\/staff\/([\w.-]+)\/documents$/, ["manage_staff", "manage_team"], ({ m, user, body }) => svc.addDocument(database, m[1], body, user.username, user.hub)],
    ["GET", /^\/api\/documents\/(\d+)$/, ["manage_staff", "manage_team"], async ({ m, user }) => {
      const d = await svc.getDocument(database, m[1], user.hub);
      return { file: d.buffer, type: d.mime, filename: d.file_name };
    }],
    ["DELETE", /^\/api\/documents\/(\d+)$/, ["manage_staff", "manage_team"], ({ m, user }) => svc.deleteDocument(database, m[1], user.username, user.hub)],
    ["POST", /^\/api\/(daily|stock|hubstock)\/bulk$/, "enter_data", ({ user, body, m }) => svc.bulkUpsert(database, m[1], body.rows, user.username, m[1] === "daily" ? user.hub : coacherOnly(user))],
    ["POST", /^\/api\/(daily|stock|hubstock)$/, "enter_data", ({ user, body, m }) => svc.createEntry(database, m[1], body, user.username, user.hub)],
    ["PUT", /^\/api\/(daily|stock|hubstock)\/(\d+)$/, "enter_data", ({ user, body, m }) => svc.updateEntry(database, m[1], m[2], body, user.username, user.hub)],
    ["DELETE", /^\/api\/(daily|stock|hubstock)\/(\d+)$/, "enter_data", ({ user, m }) => svc.deleteEntry(database, m[1], m[2], user.username, user.hub)],
    // Allowances add to pay, so only the admin may add, change or remove one.
    ["POST", /^\/api\/allowances$/, "view_pay", ({ user, body }) => svc.createEntry(database, "allowances", body, user.username, user.hub)],
    ["PUT", /^\/api\/allowances\/(\d+)$/, "view_pay", ({ user, body, m }) => svc.updateEntry(database, "allowances", m[1], body, user.username, user.hub)],
    ["DELETE", /^\/api\/allowances\/(\d+)$/, "view_pay", ({ user, m }) => svc.deleteEntry(database, "allowances", m[1], user.username, user.hub)],

    // Live sales: everyone who can read sees the sales; only those who may see pay get the commission and pay-so-far columns.
    ["GET", /^\/api\/live$/, ["read", "read_team"], ({ user, q }) => sales.live(database, { period: q.get("period") || new Date().toISOString().slice(0, 7), hub: user.hub || q.get("hub") || undefined,
      // a manager sees their own sales only, never the sales of the people under them
      ids: user.teamIds ? (user.employee_id ? [user.employee_id] : []) : undefined }, auth.can(user, "view_pay"))],
    // A manager's own people: their sales, today's sales and the stock they hold.
    ["GET", /^\/api\/team$/, "read_team", ({ user, q }) => team.overview(database, user, q.get("period") || new Date().toISOString().slice(0, 7))],
    ["POST", /^\/api\/sales\/confirm$/, "enter_data", ({ user, body }) => sales.confirm(database, user, body, user.hub)],
    // Bulk product upload from an Excel or CSV file, with a sample template to fill in.
    ["GET", /^\/api\/products\/template\.(xlsx|csv)$/, "manage_products", ({ m }) => ({ download: productimport.template(m[1]), type: m[1] === "csv" ? "text/csv; charset=utf-8" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", filename: `product-import-template.${m[1]}` })],
    ["POST", /^\/api\/products\/import$/, "manage_products", ({ user, body }) => (body.commit === true ? productimport.apply(database, user, body.filename, body.data) : productimport.preview(database, body.filename, body.data))],
    ["GET", /^\/api\/products\/names$/, "enter_data", () => products.names(database)],
    ["GET", /^\/api\/products$/, "manage_products", () => products.list(database)],
    ["POST", /^\/api\/products$/, "manage_products", ({ user, body }) => products.create(database, body, user.username)],
    ["GET", /^\/api\/products\/(\d+)\/stock$/, "manage_products", ({ m }) => products.stockHistory(database, m[1])],
    ["POST", /^\/api\/products\/(\d+)\/stock$/, "manage_products", ({ user, body, m }) => products.addStock(database, m[1], body, user.username)],
    ["PUT", /^\/api\/products\/(\d+)\/stock$/, "manage_products", ({ user, body, m }) => products.setStock(database, m[1], body, user.username)],
    ["POST", /^\/api\/product-stock\/(\d+)\/remove$/, "manage_products", ({ user, body, m }) => {
      if (user.role !== "admin") throw svc.httpError(403, "Only the admin can take stock back from the hubs and sellers");
      return products.removeLine(database, m[1], body, user.username);
    }],
    ["PUT", /^\/api\/product-stock\/(\d+)$/, "manage_products", ({ user, body, m }) => products.editStock(database, m[1], body, user.username)],
    ["DELETE", /^\/api\/product-stock\/(\d+)$/, "manage_products", ({ user, m }) => products.removeStock(database, m[1], user.username)],
    ["PUT", /^\/api\/products\/(\d+)$/, "manage_products", ({ user, body, m }) => products.update(database, m[1], body, user.username)],
    ["GET", /^\/api\/products\/(\d+)\/usage$/, "manage_products", ({ m }) => products.usage(database, m[1])],
    ["DELETE", /^\/api\/products\/(\d+)$/, "manage_products", ({ user, m, q }) => products.remove(database, m[1], user.username, { force: q.get("force") === "1" })],
    ["GET", /^\/api\/reports\/product-profit$/, "manage_products", ({ q }) => products.profitReport(database, q.get("period"))],
    ["POST", /^\/api\/staff\/([\w.-]+)\/leave$/, ["manage_staff", "manage_team"], ({ user, body, m }) => people.leave(database, m[1], body, user.username, user.hub)],
    ["POST", /^\/api\/staff\/([\w.-]+)\/rehire$/, ["manage_staff", "manage_team"], ({ user, body, m }) => people.rehire(database, m[1], body, user.username, user.hub)],
    ["GET", /^\/api\/loans$/, "view_pay", ({ user, q }) => loans.list(database, { employee_id: q.get("employee_id") || undefined,
      hub: user.hub || q.get("hub") || undefined, status: q.get("status") || undefined, period: q.get("period") || undefined })],
    ["POST", /^\/api\/loans$/, "manage_loans", ({ user, body }) => loans.create(database, body, user.username, user.hub)],
    ["PUT", /^\/api\/loans\/(\d+)$/, "manage_loans", ({ user, body, m }) => loans.update(database, m[1], body, user.username, user.hub)],
    ["DELETE", /^\/api\/loans\/(\d+)$/, "manage_loans", ({ user, m }) => loans.remove(database, m[1], user.username, user.hub)],

    ["GET", /^\/api\/dashboard$/, "read", async ({ user, q }) => {
      const d = await svc.dashboard(database, q.get("period"), user.hub || q.get("hub") || undefined,
        q.get("from") && q.get("to") ? { from: q.get("from"), to: q.get("to") } : null);
      return auth.can(user, "view_pay") ? d : hidePay(d);
    }],
    // The audit trail: the admin sees everything; others do not see pay approvals or sign-ins and downloads, and a hub user only their own actions.
    ["GET", /^\/api\/audit$/, "read", ({ user, q }) => svc.auditSearch(database, {
      table: q.get("table"), key: q.get("key"), user: user.hub ? user.username : q.get("user"), from: q.get("from"), to: q.get("to"), action: q.get("action"), limit: q.get("limit"),
      noPay: !auth.can(user, "view_pay"), noAccess: !auth.can(user, "manage_users") })],
    ["GET", /^\/api\/periods$/, "read", async ({ user }) => {
      const rows = await svc.listPeriods(database);
      return auth.can(user, "view_pay") ? rows : rows.map(({ to_bank, net_pay, ...rest }) => rest);
    }],
    ["GET", /^\/api\/review-queue$/, "view_pay", ({ user }) => svc.reviewQueue(database, user.hub)],
    ["GET", /^\/api\/reports\/balances$/, "view_pay", async ({ user }) => (await svc.balancesReport(database)).filter((r) => !user.hub || r.hub === user.hub)],
    ["GET", /^\/api\/reports\/stock$/, "read", async ({ user, q }) => (await svc.stockReport(database, q.get("period"))).filter((r) => !user.hub || r.hub === user.hub)],
    ["GET", /^\/api\/reports\/commission$/, "view_pay", async ({ user, q }) => (await svc.commissionReport(database, q.get("period"))).filter((r) => !user.hub || r.hub === user.hub)],

    ["GET", /^\/api\/payroll\/(\d{4}-\d{2})$/, "view_pay", async ({ m, user, q }) => {
      const p = await svc.getPeriod(database, m[1], { detail: q.get("slim") !== "1" }); // ?slim=1 leaves out each person's full working
      return user.hub ? { ...p, rows: p.rows.filter((r) => r.hub === user.hub) } : p;
    }],
    ["POST", /^\/api\/payroll\/(\d{4}-\d{2})\/run$/, "run_payroll", ({ m, user }) => svc.runPeriod(database, m[1], user.username)],
    ["POST", /^\/api\/payroll\/(\d{4}-\d{2})\/finalize$/, "finalize", ({ m, user }) => svc.finalizePeriod(database, m[1], user.username)],
    // What was actually paid for the month: part and full payments, by cash, cheque or bank. Recorded by the admin, also after the month is closed.
    ["GET", /^\/api\/payroll\/(\d{4}-\d{2})\/payments$/, "view_pay", ({ m, user }) => payments.list(database, m[1], user.hub || undefined)],
    ["POST", /^\/api\/payroll\/(\d{4}-\d{2})\/payments$/, "run_payroll", ({ m, user, body }) => payments.record(database, user, m[1], body)],
    ["POST", /^\/api\/payroll\/(\d{4}-\d{2})\/payments\/bulk$/, "run_payroll", ({ m, user, body }) => payments.payMany(database, user, m[1], body)],
    ["PUT", /^\/api\/payments\/(\d+)$/, "run_payroll", ({ body, user, m }) => payments.edit(database, user, m[1], body)],
    ["DELETE", /^\/api\/payments\/(\d+)$/, "run_payroll", ({ m, user }) => payments.remove(database, user, m[1])],
    ["POST", /^\/api\/payroll\/(\d{4}-\d{2})\/([\w.-]+)\/(approve|reject)$/, "review", ({ m, user, body }) =>
      svc.review(database, m[1], m[2], user.username, m[3] === "approve" ? "approved" : "rejected", body.note)],
    ["GET", /^\/api\/payroll\/(\d{4}-\d{2})\/payslips(?:\/([\w.-]+))?\.pdf$/, "view_pay", async ({ m, user }) => {
      const f = await exporter.payslipsPdf(database, m[1], m[2], user.hub);
      return { download: f.data, type: f.type, filename: f.filename };
    }],
    ["GET", /^\/api\/export\/([a-z-]+)\.(xlsx|pdf)$/, "read", async ({ m, user, q }) => {
      const f = await exporter.make(database, m[1], m[2], { can: (p) => auth.can(user, p), hub: user.hub || q.get("hub") || undefined, period: q.get("period") || undefined, query: q, username: user.username });
      return { download: f.data, type: f.type, filename: f.filename };
    }],
    ["GET", /^\/api\/payroll\/(\d{4}-\d{2})\/payslips(?:\/([\w.-]+))?$/, "view_pay", async ({ m, user }) =>
      ({ html: await reports.payslipHtml(database, m[1], m[2], user.hub) })],
    ["GET", /^\/api\/payroll\/(\d{4}-\d{2})\/register$/, "view_pay", async ({ m }) => ({ html: await reports.registerHtml(database, m[1]) })],
    ["GET", /^\/api\/payroll\/(\d{4}-\d{2})\/register\.csv$/, "export", async ({ m }) =>
      ({ csv: await reports.registerCsv(database, m[1]), filename: `payroll-register-${m[1]}.csv` })],
    // One person's full working. Listed last so it never shadows /register or /payslips.
    ["GET", /^\/api\/payroll\/(\d{4}-\d{2})\/([\w.-]+)$/, "view_pay", ({ m, user }) => svc.getPeriodRow(database, m[1], m[2], user.hub)],
  ];

  // Every request runs with its address and browser, so each audit row (including those the database writes itself) can say where it came from.
  return function handler(req, res) {
    const forwarded = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    const ctx = { ip: (forwarded || req.socket?.remoteAddress || "").replace(/^::ffff:/, "").slice(0, 64), agent: String(req.headers["user-agent"] || "").slice(0, 220), enc: String(req.headers["accept-encoding"] || "") };
    return db.requestContext.run(ctx, () => handle(req, res));
  };

  async function handle(req, res) {
    const url = new URL(req.url, "http://localhost");
    let who = null;
    try {
      if (!url.pathname.startsWith("/api/")) {
        if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method not allowed", "text/plain");
        return serveStatic(req, res, url.pathname);
      }
      database = database || (await dbReady);
      const route = routes.find(([method, re]) => method === req.method && re.test(url.pathname));
      if (!route) return send(res, 404, { error: "Not found" });
      const [method, re, perm, fn] = route;
      // Custom header forces a CORS preflight, so other sites cannot forge state-changing requests.
      if (method !== "GET" && req.headers["x-requested-with"] !== "fetch") throw svc.httpError(403, "Missing request header");
      const user = await auth.userFromToken(database, cookie(req, "sid"));
      who = user?.username || null;
      if (perm === "auth" && !user) throw svc.httpError(401, "Please sign in");
      if (perm && perm !== "auth") auth.requirePerm(user, perm);
      const body = method === "GET" ? {} : await readJson(req);
      const out = await fn({ req, res, user, body, m: re.exec(url.pathname), q: url.searchParams });
      await recordUse(database, method, url, user);
      if (out && out.html) return send(res, 200, out.html, "text/html; charset=utf-8", { "Content-Security-Policy": REPORT_CSP });
      if (out && out.csv !== undefined) {
        return send(res, 200, "﻿" + out.csv, "text/csv; charset=utf-8", { "Content-Disposition": `attachment; filename="${out.filename}"` });
      }
      if (out && out.file !== undefined) {
        // An uploaded scan: shown in the browser, but never allowed to run scripts or load anything.
        return send(res, 200, out.file, out.type, { "Content-Disposition": `inline; filename="${encodeURIComponent(out.filename)}"`, ...(out.cache ? { "Cache-Control": out.cache } : {}),
          "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; object-src 'self'; sandbox" });
      }
      if (out && out.download !== undefined) {
        return send(res, 200, out.download, out.type, { "Content-Disposition": `attachment; filename="${out.filename}"` });
      }
      return send(res, 200, out);
    } catch (err) {
      const status = err.status || 500;
      if (status === 500) console.error(err);
      // Someone signed in asked for something their role does not allow: worth knowing, once in a while.
      if (status === 403 && who && database) {
        await db.logEvent(database, { user: who, table: "session", key: who, action: "denied", detail: { path: url.pathname, method: req.method }, dedupeMinutes: 5 }).catch(() => {});
      }
      send(res, status, { error: status === 500 ? "Something went wrong — please try again" : err.message });
    }
  }
}

// Reading is use too: who exported a report, opened someone's payslip or the payroll, or looked at a scanned document. A change is already in
// the trail through the database; this adds what a change cannot show. A failure to write the line never blocks the request.
const USE = [
  [/^\/api\/export\/([a-z-]+)\.(xlsx|pdf)$/, (m, q) => ({ table: "export", action: "export", key: `${m[1]}.${m[2]}`, detail: { period: q.get("period") || undefined, hub: q.get("hub") || undefined } })],
  [/^\/api\/staff\/([\w.-]+)\/report\.pdf$/, (m, q) => ({ table: "export", action: "export", key: `report.pdf ${m[1]} ${q.get("period") || ""}`.trim() })],
  [/^\/api\/me\/report\.pdf$/, (m, q) => ({ table: "export", action: "export", key: `my report.pdf ${q.get("period") || ""}`.trim() })],
  [/^\/api\/payroll\/(\d{4}-\d{2})\/payslips(?:\/([\w.-]+))?\.pdf$/, (m) => ({ table: "export", action: "export", key: `payslips.pdf ${m[1]}${m[2] ? " " + m[2] : ""}` })],
  [/^\/api\/payroll\/(\d{4}-\d{2})\/register(\.csv)?$/, (m) => ({ table: "export", action: m[2] ? "export" : "view", key: `register${m[2] || ""} ${m[1]}`, detail: { period: m[1] } })],
  [/^\/api\/payroll\/(\d{4}-\d{2})\/payslips(?:\/([\w.-]+))?$/, (m) => ({ table: "view", action: "view", key: `payslips ${m[1]}${m[2] ? " " + m[2] : ""}`, dedupeMinutes: 10 })],
  [/^\/api\/payroll\/(\d{4}-\d{2})$/, (m) => ({ table: "view", action: "view", key: `payroll ${m[1]}`, dedupeMinutes: 10 })],
  [/^\/api\/payroll\/(\d{4}-\d{2})\/([\w.-]+)$/, (m) => (m[2] === "register" || m[2] === "payslips" ? null : { table: "view", action: "view", key: `payroll ${m[1]} ${m[2]}`, dedupeMinutes: 10 })],
  [/^\/api\/reports\/(commission|balances)$/, (m) => ({ table: "view", action: "view", key: `report ${m[1]}`, dedupeMinutes: 10 })],
  [/^\/api\/(?:me\/)?documents\/(\d+)$/, (m) => ({ table: "staff_documents", action: "view", key: `document ${m[1]}`, dedupeMinutes: 10 })],
];
async function recordUse(database, method, url, user) {
  if (method !== "GET" || !user) return;
  for (const [re, make] of USE) {
    const m = re.exec(url.pathname);
    if (!m) continue;
    const e = make(m, url.searchParams);
    if (!e) return;
    try { await db.logEvent(database, { user: user.username, ...e }); } catch (err) { console.error("audit:", err.message); }
    return;
  }
}

const createServer = (database) => http.createServer(createHandler(database));

if (require.main === module) {
  const PORT = Number(process.argv[3] || process.env.PAYROLL_PORT || process.env.PORT || 8090);
  const HOST = process.env.PAYROLL_HOST || (process.env.PORT ? "0.0.0.0" : "127.0.0.1");
  const target = process.argv[2] || process.env.DATABASE_URL || undefined;
  db.open(target).then(async (database) => {
    createServer(database).listen(PORT, HOST, async () => {
      console.log(`Payroll running at http://${HOST === "0.0.0.0" ? "localhost" : HOST}:${PORT}  (database: ${/^postgres/.test(target || "") ? "Postgres" : target || "data/pglite"})`);
      if (!(await auth.hasUsers(database))) console.log("No users yet — open the page to create the first admin account.");
      // One automatic backup a day, kept inside the database (the latest ten).
      const daily = () => recovery.dailyBackup(database).catch((e) => console.error("backup:", e.message));
      daily(); setInterval(daily, 3600e3).unref();
    });
  }).catch((err) => { console.error("Could not open the database:", err.message); process.exit(1); });
}

module.exports = { createServer, createHandler };
