/**
 * Build-time config resolution (deployment readiness).
 *
 * These tests load the REAL `app.config.js` — the file Expo evaluates for every
 * build — with different `process.env` values, so a regression that drops env
 * injection (and silently ships mock mode forever) fails here instead of on a
 * device.
 *
 * No Expo, Metro, or test framework is needed: `app.config.js` and
 * `config/extra.js` are plain CommonJS and only import `./app.json`.
 *
 * Run with: node --test test/*.test.mjs
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const appJson = require("../app.json");
const appConfig = require("../app.config.js");
const { ENV_NAMES } = require("../config/extra.js");

const ENV_VARS = ["API_BASE", "SUPABASE_URL", "SUPABASE_ANON_KEY",
  "STRIPE_CHECKOUT_SUCCESS_URL", "STRIPE_CHECKOUT_CANCEL_URL"];

/**
 * Run `fn` with exactly the given values for the three config env vars.
 * Any pre-existing values (e.g. from the developer's shell) are saved and
 * restored so the test is independent of the environment it runs in.
 */
function withEnv(values, fn) {
  const saved = new Map();
  for (const name of ENV_VARS) {
    saved.set(name, Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : undefined);
    delete process.env[name];
  }
  for (const [name, value] of Object.entries(values)) {
    process.env[name] = value;
  }
  try {
    return fn();
  } finally {
    for (const name of ENV_VARS) {
      const value = saved.get(name);
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

/** The `extra` block Expo would resolve for the given environment. */
function resolveFor(values) {
  return withEnv(values, () => appConfig().expo.extra);
}

test("appConfigExportsAFunctionExpoCanEvaluate", () => {
  // Expo accepts an object OR a function. The function form is what lets this
  // file be called repeatedly in this same process with different env values.
  assert.equal(typeof appConfig, "function");
  const config = appConfig();
  assert.ok(config && typeof config === "object", "config must be an object");
  assert.ok(config.expo && typeof config.expo === "object", "config.expo must be an object");
});

test("noEnvPreservesMockModeExactly", () => {
  // (a) The deployment blocker this change fixes must not create a new one:
  // with nothing set, `extra` is byte-for-byte the current app.json block, so
  // `src/lib/env.ts` reports hasApi === false and the app renders mock data.
  const extra = resolveFor({});
  assert.deepEqual(extra, {
    apiBase: "",
    supabaseUrl: "",
    supabaseAnonKey: "",
  });
  assert.deepEqual(extra, appJson.expo.extra);
});

test("allEnvValuesLandInExtra", () => {
  // (b) A build with the credentials set is no longer mock mode.
  const extra = resolveFor({
    API_BASE: "https://api.snaplist.example",
    SUPABASE_URL: "https://project.supabase.co",
    SUPABASE_ANON_KEY: "anon-key-value",
  });
  assert.deepEqual(extra, {
    apiBase: "https://api.snaplist.example",
    supabaseUrl: "https://project.supabase.co",
    supabaseAnonKey: "anon-key-value",
  });
});

test("partialEnvSetsOnlyThatKey", () => {
  // (c) Only API_BASE set: the Supabase pair stays empty, so hasSupabase is
  // false while hasApi is true. This is the mixed state a preview build can
  // legitimately be in and it must not be silently filled with a placeholder.
  const extra = resolveFor({ API_BASE: "https://api.snaplist.example" });
  assert.deepEqual(extra, {
    apiBase: "https://api.snaplist.example",
    supabaseUrl: "",
    supabaseAnonKey: "",
  });
});

test("blankEnvValuesDoNotDisableMockModeByAccident", () => {
  // `export API_BASE=` (or a whitespace-only value) means "not configured",
  // not "a URL of empty string". The runtime `str()` helper in env.ts trims,
  // but resolving to "" here keeps the two layers consistent.
  const extra = resolveFor({ API_BASE: "   ", SUPABASE_URL: "", SUPABASE_ANON_KEY: "\t" });
  assert.deepEqual(extra, {
    apiBase: "",
    supabaseUrl: "",
    supabaseAnonKey: "",
  });
});

test("envValuesAreTrimmed", () => {
  const extra = resolveFor({ API_BASE: "  https://api.snaplist.example  " });
  assert.equal(extra.apiBase, "https://api.snaplist.example");
});

test("theStaticAppJsonBaseIsPreserved", () => {
  // Env overrides must touch only `extra`. Renaming the app, dropping the
  // camera plugin, or changing the bundle id here would be a silent release
  // regression that has nothing to do with credentials.
  const config = withEnv({ API_BASE: "https://api.snaplist.example" }, () => appConfig());
  assert.equal(config.expo.name, appJson.expo.name);
  assert.equal(config.expo.slug, appJson.expo.slug);
  assert.equal(config.expo.version, appJson.expo.version);
  assert.deepEqual(config.expo.plugins, appJson.expo.plugins);
  assert.equal(config.expo.ios.bundleIdentifier, appJson.expo.ios.bundleIdentifier);
  assert.equal(config.expo.android.package, appJson.expo.android.package);
});

test("envVariableNamesMatchTheDocumentedContract", () => {
  // The names are the public build contract: EAS environments and CI must set
  // these exact variables. Renaming one without updating the docs/test is a
  // silent return to mock mode.
  assert.deepEqual(ENV_NAMES, {
    apiBase: "API_BASE",
    supabaseUrl: "SUPABASE_URL",
    supabaseAnonKey: "SUPABASE_ANON_KEY",
  });
});

test("checkout uses the merchant return URLs only when both are configured", () => {
  const ok = "https://seller.example/paid";
  const cancel = "https://seller.example/cancel";
  assert.equal(resolveFor({ STRIPE_CHECKOUT_SUCCESS_URL: ok }).checkoutSuccessUrl, undefined);
  const config = resolveFor({ STRIPE_CHECKOUT_SUCCESS_URL: ok, STRIPE_CHECKOUT_CANCEL_URL: cancel });
  assert.equal(config.checkoutSuccessUrl, ok);
  assert.equal(config.checkoutCancelUrl, cancel);
});
