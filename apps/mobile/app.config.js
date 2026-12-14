"use strict";

/**
 * Dynamic Expo config (SDK 51).
 *
 * `app.json` stays the static base — it is still the file to edit for name,
 * version, plugins, permissions, bundle ids and the empty `extra` defaults.
 * This file imports it and overrides only `expo.extra`, which is how a real
 * build receives its backend URL and Supabase credentials at build time.
 *
 * Why a config file at all: `app.json` is committed with empty `extra` values,
 * so without this every production build would ship empty credentials and the
 * app would run in mock mode forever. `src/lib/env.ts` already reads
 * `Constants.expoConfig.extra`; nothing in the app changes.
 *
 * Environment variables (plain names, matching `.env.example`):
 *   API_BASE          -> extra.apiBase
 *   SUPABASE_URL      -> extra.supabaseUrl
 *   SUPABASE_ANON_KEY -> extra.supabaseAnonKey
 *
 * These are read in Node at config-evaluation time, so they do NOT need the
 * `EXPO_PUBLIC_` prefix that client-bundle `process.env` reads require. The
 * resolved values are baked into `extra` and consumed via `expo-constants`.
 * A non-blank env value wins; otherwise the app.json value is kept, so an
 * environment with none of these set is exactly the current mock mode.
 *
 * Exported as a function so Expo evaluates it per build; it takes no argument
 * and needs none (the app.json base is imported directly), which also makes it
 * callable from the Node test suite without Expo installed.
 */

const appJson = require("./app.json");
const { resolveExtra } = require("./config/extra");

function appConfig() {
  const base = appJson.expo || {};
  return {
    ...appJson,
    expo: {
      ...base,
      // Keep any future extra keys from app.json, then apply the resolved three.
      extra: {
        ...(base.extra || {}),
        ...resolveExtra(process.env, base.extra),
        ...(process.env.STRIPE_CHECKOUT_SUCCESS_URL && process.env.STRIPE_CHECKOUT_CANCEL_URL
          ? {
              checkoutSuccessUrl: process.env.STRIPE_CHECKOUT_SUCCESS_URL.trim(),
              checkoutCancelUrl: process.env.STRIPE_CHECKOUT_CANCEL_URL.trim(),
            }
          : {}),
      },
    },
  };
}

module.exports = appConfig;
