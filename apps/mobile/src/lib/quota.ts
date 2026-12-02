/**
 * Plan / limit / usage as DATA, never as hardcoded copy (E6-T4 follow-up).
 *
 * Two server facts were being discarded:
 *
 *   - a 402 carries `error.details = {plan, limit, used}` (`apps/api/routers/items.py`,
 *     `quota_error`) — the caller's own ceiling;
 *   - `GET /v1/usage` carries `plan`, `items_included`, `items_used`, `items_remaining`
 *     (`apps/api/routers/usage.py`) — the same ceiling plus the remaining count.
 *
 * The paywall used to print "3 free items" and "400 items/month" regardless, so a Starter or
 * Pro seller (or a deployment with a different limit) was shown someone else's story. This
 * module turns both shapes into one `QuotaInfo` and builds the seller-facing copy from it.
 *
 * Rules:
 *   1. Never invent a number. If the server sent no usable details, the copy is neutral prose
 *      with no digits — no `free_tier_item_limit` constant leaks into a screen.
 *   2. A `reason_code` is never rendered (`docs/CONTRACTS.md` §6); none of these strings is
 *      built from an error code.
 *   3. Headless: no React / Expo imports, so the node suite compiles it directly.
 */

import type { UsageResponse } from "./apiCore";

export type PlanName = "free" | "starter" | "pro";

export interface QuotaInfo {
  plan: PlanName | null;
  /** Items included in the current period, or null when the server did not say. */
  limit: number | null;
  used: number | null;
  remaining: number | null;
}

const PLANS: readonly PlanName[] = ["free", "starter", "pro"];

function asPlan(raw: unknown): PlanName | null {
  return typeof raw === "string" && (PLANS as readonly string[]).includes(raw)
    ? (raw as PlanName)
    : null;
}

/** A non-negative whole number from a wire value (details are strings, usage is numeric). */
function asCount(raw: unknown): number | null {
  const value =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && raw.trim().length > 0
        ? Number(raw.trim())
        : Number.NaN;
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function remainingFor(
  limit: number | null,
  used: number | null,
  remaining: number | null,
): number | null {
  if (remaining !== null) return remaining;
  if (limit !== null && used !== null) return Math.max(0, limit - used);
  return null;
}

/** `GET /v1/usage` -> the shared quota shape. */
export function quotaFromUsage(usage: UsageResponse): QuotaInfo {
  const limit = asCount(usage.items_included);
  const used = asCount(usage.items_used);
  return {
    plan: asPlan(usage.plan),
    limit,
    used,
    remaining: remainingFor(limit, used, asCount(usage.items_remaining)),
  };
}

/**
 * A 402's `error.details` -> the shared quota shape.
 *
 * Returns null when the envelope carried nothing usable, so the caller can fall back to a
 * neutral line instead of printing a fabricated limit. A partial body (say `plan` only) is
 * kept: it is still the server's answer, and the copy renders only the fields that exist.
 */
export function quotaFromErrorDetails(
  details: Record<string, string> | null | undefined,
): QuotaInfo | null {
  if (!details) return null;
  const plan = asPlan(details.plan);
  const limit = asCount(details.limit);
  const used = asCount(details.used);
  if (plan === null && limit === null && used === null) return null;
  return { plan, limit, used, remaining: remainingFor(limit, used, null) };
}

/**
 * The bare plan name, for the app header. A Starter subscriber was being shown "Free"
 * because the shell only knew a boolean `isPro`; the account's own plan is in `GET /v1/usage`
 * (and the create 402's details) and is the truthful thing to display.
 */
export function planName(plan: PlanName | null): string | null {
  if (plan === "free") return "Free";
  if (plan === "starter") return "Starter";
  if (plan === "pro") return "Pro";
  return null;
}

function planLabel(plan: PlanName | null): string | null {
  const name = planName(plan);
  return name === null ? null : `${name} plan`;
}

/**
 * The one line that states the seller's own plan and ceiling. Contains digits only when the
 * server supplied them; otherwise it is a neutral sentence. Used by every quota paywall so the
 * "3 free items" story cannot come back.
 */
export function quotaSummaryLine(quota: QuotaInfo | null): string {
  if (!quota) return "Your plan's item limit is reached this month.";
  const label = planLabel(quota.plan);
  if (quota.limit === null) {
    return label
      ? `${label} · item limit reached this month`
      : "Your plan's item limit is reached this month.";
  }
  if (quota.used !== null) {
    return `${label ?? "Your plan"} · ${quota.used} of ${quota.limit} items used this month`;
  }
  if (quota.remaining !== null) {
    return `${label ?? "Your plan"} · ${quota.remaining} of ${quota.limit} items left this month`;
  }
  return `${label ?? "Your plan"} · ${quota.limit} items per month`;
}

/** Paywall triggers, duplicated as a local union so this module stays dependency-free. */
export type PaywallTriggerId = "upload_4th" | "on_model" | "export_limit";

export interface PaywallUpgradeMode {
  /** False in live mode: there is no checkout, so Upgrade must not grant anything. */
  upgradeEnabled: boolean;
  upgradeLabel: string;
}

/**
 * Live mode has no subscription flow. The button says so and is disabled rather than silently
 * pretending to have upgraded the seller; mock mode keeps the demo funnel.
 */
export function paywallUpgradeMode(live: boolean): PaywallUpgradeMode {
  return live
    ? { upgradeEnabled: false, upgradeLabel: "Subscriptions aren't live yet" }
    : { upgradeEnabled: true, upgradeLabel: "Upgrade to Pro" };
}

export interface PaywallCopy extends PaywallUpgradeMode {
  title: string;
  body: string;
  /** Empty when there is no plan to show (on-model) — render nothing, not a blank line. */
  planLine: string;
}

/**
 * Seller copy for one quota wall. The limit comes from `quota`; when it is absent the prose
 * names no number at all. `live` decides the Upgrade affordance, not the numbers.
 */
export function paywallCopy(
  trigger: PaywallTriggerId,
  quota: QuotaInfo | null,
  live: boolean,
): PaywallCopy {
  const upgrade = paywallUpgradeMode(live);
  const limitLine = quotaSummaryLine(quota);
  const hasLimit = quota !== null && quota.limit !== null;
  const liveTail = " Subscriptions aren't live yet.";
  const mockTail = " Upgrade to keep going.";

  switch (trigger) {
    case "upload_4th":
      return {
        ...upgrade,
        title: "You've reached your item limit",
        body: (hasLimit ? limitLine : "Your plan's item limit is reached for this month.") +
          (live ? liveTail : mockTail),
        planLine: limitLine,
      };
    case "export_limit":
      return {
        ...upgrade,
        title: "You've reached your export limit",
        body: (hasLimit
          ? `${limitLine}. This period's export allowance is used.`
          : "Your plan's export allowance is used for this period.") +
          (live ? liveTail : mockTail),
        planLine: limitLine,
      };
    case "on_model":
      return {
        ...upgrade,
        title: "On-model is a Pro feature",
        body:
          "On-model rendering is not available on your current plan." +
          (live ? liveTail : " Upgrade to try it."),
        // The item quota is irrelevant to a plan-gated feature; show only the plan.
        planLine: planLabel(quota?.plan ?? null) ?? "",
      };
  }
}
