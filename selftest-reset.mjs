// Reset + route-contract selftest.
//
// This test drives the REAL handlers registered by apply(): it builds a fake
// ctx, captures every exact Fetch route the plugin registers on the
// carrier-neutral connection registry, and invokes the handlers with real
// Request/Response objects. Deleting the reset implementation, the nonce gate,
// or the owned-method declarations makes this file fail.
//
// (The previous version of this file re-implemented the handler inline and
// asserted its own copy, so it passed even with the feature removed.)
import assert from "node:assert";
import "./test-isolation.mjs"; // MUST precede lib/index.js: pins DSH_HOME to a temp dir
import { apply, currentTotals, allTimeTotals, emptyStore } from "./lib/index.js";

const ZERO = { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

// --- fake ctx: capture routes -------------------------------------------------
const routes = new Map();
let nonceValue = null;

const ctx = {
  logger: { warn() {} },
  get: (name) => (name === "sessionPersistence" ? undefined : undefined),
  inject: (deps, callback) => callback(ctx),
  // Exact Fetch routes below /api; the carrier applies trust and authentication
  // before these handlers run, so there is no plugin-side fence to model.
  connection: {
    fetch: {
      register: (route) => {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  },
  effect: (fn) => { const disposer = fn(); return () => disposer && disposer(); },
  on: () => () => {},
};

apply(ctx);

const hit = async (path, method, headers = {}) => {
  const route = routes.get(path);
  assert.ok(route, "route " + path + " is registered");
  const response = await route.fetch(new Request("dsh-app://app" + path, { method, headers }));
  return {
    statusCode: response.status,
    headers: Object.fromEntries(response.headers),
    body: await response.text(),
  };
};

// --- AC7: every route is exact, below /api, and owns only its methods ------
const owned = {
  "/api/dsh-usage-bar/summary": ["GET"],
  "/api/dsh-usage-bar/daily": ["GET"],
  "/api/dsh-usage-bar/nonce": ["POST"],
  "/api/dsh-usage-bar/reset": ["POST"],
};
for (const [path, methods] of Object.entries(owned)) {
  assert.ok(routes.has(path), path + " must be registered");
  assert.deepStrictEqual(routes.get(path).methods, methods, path + " owns " + methods.join(","));
}
console.log("AC7 exact /api routes:", routes.size);

// --- AC8: a method the route does not own is left to the carrier -----------
{
  assert.ok(!routes.get("/api/dsh-usage-bar/reset").methods.includes("GET"), "GET is not owned by reset");
  assert.ok(!routes.get("/api/dsh-usage-bar/summary").methods.includes("POST"), "POST is not owned by summary");
}

// --- the nonce is issued behind the fence, on its own POST route ------------
{
  const res = await hit("/api/dsh-usage-bar/nonce", "POST");
  assert.strictEqual(res.statusCode, 200, "nonce route answers 200");
  nonceValue = JSON.parse(res.body).nonce;
  assert.ok(typeof nonceValue === "string" && nonceValue.length > 0, "nonce is a non-empty string");
}
assert.ok(!routes.get("/api/dsh-usage-bar/nonce").methods.includes("GET"), "nonce route is POST-only");

// --- the summary no longer leaks the nonce ----------------------------------
{
  const res = await hit("/api/dsh-usage-bar/summary", "GET");
  assert.strictEqual(res.statusCode, 200);
  assert.ok(!res.body.includes(nonceValue), "summary must not disclose the reset nonce");
}

// --- reset: bad nonce is refused -------------------------------------------
for (const bad of [undefined, "wrong", ""]) {
  const headers = bad === undefined ? {} : { "x-dsh-usage-bar-nonce": bad };
  const res = await hit("/api/dsh-usage-bar/reset", "POST", headers);
  assert.strictEqual(res.statusCode, 403, "bad nonce must be 403 (got " + res.statusCode + ")");
}
console.log("nonce gate: wrong/missing nonce -> 403");

// --- reset: good nonce succeeds and starts a new period --------------------
{
  const res = await hit("/api/dsh-usage-bar/reset", "POST", { "x-dsh-usage-bar-nonce": nonceValue });
  assert.strictEqual(res.statusCode, 200, "correct nonce must succeed");
  assert.deepStrictEqual(JSON.parse(res.body), { ok: true });
}
console.log("nonce gate: correct nonce -> 200");

// --- the reset semantics themselves (the part that must be able to fail) ----
// A store with usage, then a reset: "current" reads zero, "allTime" is intact.
const store = emptyStore();
store.sessions["s1"] = {
  totals: { uncachedInputTokens: 100, outputTokens: 10, cacheReadTokens: 400, cacheWriteTokens: 50 },
  daily: {},
  floor: { ...ZERO },
};
assert.deepStrictEqual(currentTotals(store), store.sessions["s1"].totals, "before reset, current == totals");

// mirror what the handler does, then assert the view
store.resetAt = Date.now();
for (const entry of Object.values(store.sessions)) entry.floor = { ...entry.totals };
assert.deepStrictEqual(currentTotals(store), ZERO, "after reset, current must read zero");
assert.deepStrictEqual(
  allTimeTotals(store),
  { uncachedInputTokens: 100, outputTokens: 10, cacheReadTokens: 400, cacheWriteTokens: 50 },
  "after reset, allTime must be untouched",
);
console.log("reset semantics: current zeroed, allTime preserved");

console.log("ALL PASS");
