"use strict";

/**
 * Build-time resolution of the `expo.extra` credentials.
 *
 * Kept in its own CommonJS module (not TypeScript) so that:
 *   - `app.config.js` can `require` it while Expo evaluates the config in Node,
 *   - `test/app-config.test.mjs` can require it without Expo or Metro installed,
 *   - `tsconfig.json` (which includes only TypeScript files) is unaffected.
 *
 * Names come from the repo's `.env.example` (`API_BASE`, `SUPABASE_URL`,
 * `SUPABASE_ANON_KEY`). They are read from plain `process.env` here, NOT
 * `EXPO_PUBLIC_*`: this file runs in Node while Expo resolves the config, so the
 * usual client-bundle inlining rule does not apply. The resolved values reach
 * the app through `expo-constants` (`Constants.expoConfig.extra`), which
 * `src/lib/env.ts` already reads. See docs/BUILD.md.
 *
 * Precedence: a non-blank value in `process.env` wins; otherwise the value
 * already present in app.json is kept. Because app.json currently ships all
 * three as empty strings, running with no environment set resolves to exactly
 * the same empty `extra` as before — mock mode is preserved byte-for-byte.
 */

/** The three keys that make up `expo.extra`. No other key is invented here. */
const EXTRA_KEYS = ["apiBase", "supabaseUrl", "supabaseAnonKey"];

/** Environment variable that feeds each `extra` key. */
const ENV_NAMES = {
  apiBase: "API_BASE",
  supabaseUrl: "SUPABASE_URL",
  supabaseAnonKey: "SUPABASE_ANON_KEY",
};

/** True only for a string that has non-whitespace content. */
function nonBlank(value) {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Resolve the three `extra` values.
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} env
 * @param {{ apiBase?: string, supabaseUrl?: string, supabaseAnonKey?: string }} [baseExtra]
 *        Values already present in app.json, used as the fallback.
 * @returns {{ apiBase: string, supabaseUrl: string, supabaseAnonKey: string }}
 */
function resolveExtra(env, baseExtra) {
  const base = baseExtra || {};
  const resolved = {};
  for (const key of EXTRA_KEYS) {
    const envValue = env ? env[ENV_NAMES[key]] : undefined;
    if (nonBlank(envValue)) {
      resolved[key] = envValue.trim();
    } else if (nonBlank(base[key])) {
      resolved[key] = base[key].trim();
    } else {
      resolved[key] = "";
    }
  }
  return resolved;
}

module.exports = { resolveExtra, EXTRA_KEYS, ENV_NAMES };
