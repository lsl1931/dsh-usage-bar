// Verify every claim in usage-bar-contracts.md against the real module.
import "./test-isolation.mjs"; // MUST precede lib/index.js: pins DSH_HOME to a temp dir
import * as m from "./lib/index.js";
import { readFileSync } from "node:fs";

const fail = [];
const ok = (c, msg) => { if (!c) fail.push(msg); };

// §2.3 signatures
const expected = ["apply","backfillOnce","dayKeyOf","decodeSessionLog","emptyStore","foldUsage","inject","persistedSessions","resolveHarnessHome","sumDaily","allTimeDaily","allTimeTotals","currentTotals"];
for (const n of expected) ok(n in m, "missing export: " + n);
ok(Array.isArray(m.inject) && m.inject.join(",") === "connection", "inject must be [connection]");

// §3.3 env contract
ok(m.resolveHarnessHome({ DSH_HOME: "X:/h" }) === "X:/h", "DSH_HOME must win");
ok(m.resolveHarnessHome({ DSH_HOME: "   " }).endsWith(".dsh"), "blank DSH_HOME counts as unset");
ok(m.resolveHarnessHome({}).endsWith(".dsh"), "falls back to ~/.dsh");

// §2.1 store shape
const s = m.emptyStore();
ok(s.version === 3, "emptyStore version must be 3");
ok(typeof s.resetAt === "number", "resetAt present");
ok(Object.keys(s.sessions).length === 0, "sessions starts empty");

// §2.2 exact Fetch routes, via the real apply()
const routes = new Map(); const handlers = {};
const fakeCtx = {
  logger: { warn() {} },
  get: () => undefined,
  inject: (deps, callback) => callback(fakeCtx),
  connection: { fetch: { register: (r) => { routes.set(r.path, r); return () => {}; } } },
  effect: (fn) => { const d = fn(); return () => d && d(); },
  on: (n, f) => { handlers[n] = f; return () => {}; },
};
m.apply(fakeCtx);
const expectedMethods = {
  "/api/dsh-usage-bar/summary": ["GET"],
  "/api/dsh-usage-bar/daily": ["GET"],
  "/api/dsh-usage-bar/nonce": ["POST"],
  "/api/dsh-usage-bar/reset": ["POST"],
};
for (const [p, methods] of Object.entries(expectedMethods)) {
  ok(routes.has(p), "route missing: " + p);
  ok(routes.get(p).methods.join(",") === methods.join(","), p + " must own " + methods.join(","));
}

const call = async (p, method = "GET", headers = {}) => {
  const response = await routes.get(p).fetch(new Request("dsh-app://app" + p, { method, headers }));
  return { statusCode: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
};
const r1 = await call("/api/dsh-usage-bar/summary");
ok(r1.statusCode === 200, "summary 200");
const body = JSON.parse(r1.body);
ok("current" in body && "allTime" in body && "backfilledSessions" in body && "resetAt" in body, "summary fields");
ok(typeof body.backfillFailures === "number", "summary reports backfillFailures");
for (const k of ["totals","billedInputTokens","totalTokens"]) ok(k in body.current, "current." + k);
const t = body.allTime.totals;
ok(body.allTime.billedInputTokens === t.uncachedInputTokens + t.cacheReadTokens + t.cacheWriteTokens, "billedInputTokens formula");
ok(body.allTime.totalTokens === body.allTime.billedInputTokens + t.outputTokens, "totalTokens formula");
ok(r1.headers && r1.headers["cache-control"] === "no-store", "cache-control no-store");

const r2 = await call("/api/dsh-usage-bar/daily");
ok(r2.statusCode === 200 && "daily" in JSON.parse(r2.body), "daily shape");
ok(!routes.get("/api/dsh-usage-bar/nonce").methods.includes("GET"), "nonce route is POST-only");
const r4 = await call("/api/dsh-usage-bar/reset", "POST", {});
ok(r4.statusCode === 403, "reset without nonce -> 403");

// Every route lives on the shared /api channel that both carriers dispatch.
for (const p of routes.keys()) ok(p.startsWith("/api/"), "route must live below /api: " + p);

console.log(fail.length === 0 ? "ALL PASS - code-spec claims match the implementation" : "FAILURES:\n  " + fail.join("\n  "));
if (fail.length) process.exit(1);
