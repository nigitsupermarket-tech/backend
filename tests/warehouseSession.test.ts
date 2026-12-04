// Run: npx tsx tests/warehouseSession.test.ts
// The warehouse app has its OWN login session: signing in/out of the supermarket (or another
// device's warehouse login) must not end it, and it must not touch the supermarket's cookies.
import assert from "node:assert/strict";
import path from "node:path";
process.env.JWT_SECRET = "s"; process.env.JWT_REFRESH_SECRET = "r";
const stub = (id: string, exports: any) => {
  const p = require.resolve(id);
  require.cache[p] = { id: p, filename: p, loaded: true, children: [], paths: [], path: path.dirname(p), exports } as any;
};
const users: any[] = [];
const fake: any = { user: {
  findUnique: async ({ where }: any) => users.find((u) => (where.id ? u.id === where.id : u.email === where.email)) ?? null,
  update: async ({ where, data }: any) => { Object.assign(users.find((u) => u.id === where.id)!, data); },
} };
stub("@prisma/client", { Prisma: {}, PrismaClient: class {} });
stub("../src/config/database", { __esModule: true, default: fake });
stub("../src/utils/activityLogger", { log: () => {} });
stub("../src/services/email.service", { sendVerificationEmail: async () => {}, sendPasswordResetEmail: async () => {}, sendWelcomeEmail: async () => {} });

const mkRes = () => { const r: any = { cookies: {} as any, cleared: [] as string[], body: null as any }; r.cookie = (k: string, v: string) => { r.cookies[k] = v; }; r.clearCookie = (k: string) => { r.cleared.push(k); }; r.status = () => r; r.json = (b: any) => { r.body = b; return r; }; return r; };
const run = (fn: any, req: any) => new Promise<any>((resolve, reject) => { const res = mkRes(); fn(req, res, (e: any) => (e ? reject(e) : resolve(res))).then?.(() => resolve(res), reject); });

(async () => {
  const bcrypt = (await import("bcryptjs")).default;
  const auth = await import("../src/controllers/auth.controller");
  users.push({ id: "U1", email: "a@x.com", name: "A", role: "ADMIN", appAccess: [], password: await bcrypt.hash("pw", 4), emailVerified: true,
    refreshToken: null, previousRefreshToken: null, previousRefreshTokenExpiresAt: null, warehouseRefreshToken: null, previousWarehouseRefreshToken: null, previousWarehouseRefreshExpiresAt: null });

  // supermarket login first
  let r = await run(auth.login, { body: { email: "a@x.com", password: "pw", app: "SUPERMARKET" }, cookies: {} });
  const superRefresh = r.body.data.refreshToken;
  assert.ok(r.cookies.accessToken, "supermarket keeps using cookies");

  // warehouse login: own slot, no cookies, supermarket slot untouched
  r = await run(auth.login, { body: { email: "a@x.com", password: "pw", app: "WAREHOUSE" }, cookies: {} });
  const whRefresh = r.body.data.refreshToken;
  assert.deepEqual(Object.keys(r.cookies), [], "warehouse login must not overwrite supermarket cookies");
  assert.equal(users[0].refreshToken, superRefresh, "supermarket session is untouched");
  assert.equal(users[0].warehouseRefreshToken, whRefresh);

  // supermarket logs out → warehouse session survives
  await run(auth.logout, { user: { userId: "U1" }, body: {}, cookies: {} });
  assert.equal(users[0].refreshToken, null);
  assert.equal(users[0].warehouseRefreshToken, whRefresh);

  // warehouse refresh uses the BODY token (ignores a supermarket cookie), rotates its own slot, sets no cookies
  r = await run(auth.refreshToken, { body: { refreshToken: whRefresh, app: "WAREHOUSE" }, cookies: { refreshToken: "supermarket-cookie-token" } });
  assert.deepEqual(Object.keys(r.cookies), []);
  const next = r.body.data.refreshToken;
  assert.notEqual(next, whRefresh);
  assert.equal(users[0].warehouseRefreshToken, next);
  assert.equal(users[0].previousWarehouseRefreshToken, whRefresh);
  // a second tab still holding the previous token inside the grace window is not logged out
  r = await run(auth.refreshToken, { body: { refreshToken: whRefresh, app: "WAREHOUSE" }, cookies: {} });
  assert.ok(r.body.data.accessToken);
  // a supermarket token cannot be used to refresh the warehouse session
  await assert.rejects(run(auth.refreshToken, { body: { refreshToken: superRefresh, app: "WAREHOUSE" }, cookies: {} }), /Invalid refresh token/);

  // warehouse logout clears only its slot
  users[0].refreshToken = "keep-me";
  r = await run(auth.logout, { user: { userId: "U1" }, body: { app: "WAREHOUSE" }, cookies: {} });
  assert.equal(users[0].warehouseRefreshToken, null);
  assert.equal(users[0].refreshToken, "keep-me");
  assert.deepEqual(r.cleared, [], "supermarket cookies are not cleared by a warehouse logout");


  // ── the restaurant app has its OWN slot too: it must not disturb the warehouse or supermarket sessions ──
  users[0].restaurantRefreshToken = null; users[0].previousRestaurantRefreshToken = null; users[0].previousRestaurantRefreshExpiresAt = null;
  const whBefore = users[0].warehouseRefreshToken;
  r = await run(auth.login, { body: { email: "a@x.com", password: "pw", app: "RESTAURANT" }, cookies: {} });
  assert.ok(r.body.data.accessToken && r.body.data.refreshToken, "restaurant login returns body tokens");
  assert.deepEqual(Object.keys(r.cookies), [], "no cookies for the restaurant app");
  assert.equal(users[0].warehouseRefreshToken, whBefore, "a restaurant login leaves the warehouse session alone");
  assert.equal(users[0].refreshToken, "keep-me", "and the supermarket one");
  assert.ok(users[0].restaurantRefreshToken);
  const rsRefresh = r.body.data.refreshToken;
  r = await run(auth.refreshToken, { body: { refreshToken: rsRefresh, app: "RESTAURANT" }, cookies: {} }); assert.ok(r.body.data.accessToken, "restaurant refresh works");
  await assert.rejects(run(auth.refreshToken, { body: { refreshToken: rsRefresh, app: "WAREHOUSE" }, cookies: {} }), /Invalid refresh token/, "a restaurant token cannot renew the warehouse session");
  r = await run(auth.logout, { user: { userId: "U1" }, body: { app: "RESTAURANT" }, cookies: {} });
  assert.equal(users[0].restaurantRefreshToken, null); assert.equal(users[0].warehouseRefreshToken, whBefore, "restaurant logout clears only its own slot"); assert.equal(users[0].refreshToken, "keep-me");

  console.log("warehouseSession: all tests passed");
})().catch((e) => { console.error(e); process.exit(1); });
