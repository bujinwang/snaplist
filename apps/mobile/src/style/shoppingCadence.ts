/**
 * Opt-in, foreground shopping review cadence; not a scheduler or notification service.
 * All dates are explicitly supplied local calendar dates (YYYY-MM-DD). No system clock,
 * timezone, device permissions, background jobs, persistence, provider or commerce calls.
 *
 * An enabled preference has one anchor (first review date). Weekly periods advance seven
 * calendar days; monthly periods retain the anchor's original day, clamped to the month's
 * last day if needed. Missed reviews coalesce to the latest due period, never a backlog.
 * Only an explicit user acknowledgement consumes the current period. The UI may render a
 * ready review on demand, but must not notify or make purchases based on this return value.
 */
import { recommendShoppingGaps } from "./engine";
import type { OutfitContext, ShoppingGap, StyleProfile, WardrobeItem } from "./types";

export type ShoppingCadence = "off" | "weekly" | "monthly";
export type ShoppingAcknowledgementOutcome = "reviewed" | "dismissed";
export interface ShoppingAcknowledgement {
  /** Exact scheduled occurrence acknowledged, not just the date of the click. */
  dueOn: string;
  acknowledgedOn: string;
  outcome: ShoppingAcknowledgementOutcome;
}
export type ShoppingAlertPreference = { cadence: "off" } | {
  cadence: "weekly" | "monthly";
  firstReviewOn: string;
  lastAcknowledgement: ShoppingAcknowledgement | null;
};
export type ShoppingCadenceEvaluation =
  | { status: "disabled" }
  | { status: "invalid" }
  | { status: "scheduled"; nextOn: string | null; reason: "before_first" | "acknowledged" }
  | { status: "due"; dueOn: string; nextOn: string | null; overdue: boolean };
export type ShoppingAcknowledgementResult =
  | { status: "acknowledged"; preference: ShoppingAlertPreference }
  | { status: "invalid" | "disabled" | "not_due" | "stale" };
export type DueShoppingReview =
  | Exclude<ShoppingCadenceEvaluation, { status: "due" }>
  | { status: "ready"; dueOn: string; nextOn: string | null; overdue: boolean; gaps: ShoppingGap[] }
  | {
    status: "no_recommendation";
    dueOn: string;
    nextOn: string | null;
    overdue: boolean;
    reason: "no_validated_gap_or_budget";
  };

interface LocalDay {
  year: number;
  month: number;
  day: number;
  ordinal: number;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_YEAR = 9999;
const leap = (year: number) => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
function monthLength(year: number, month: number): number {
  if (month === 2) return leap(year) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}
function daysBeforeYear(year: number): number {
  const y = year - 1;
  return 365 * y + Math.floor(y / 4) - Math.floor(y / 100) + Math.floor(y / 400);
}
const MAX_ORDINAL = daysBeforeYear(MAX_YEAR + 1) - 1;

/** Proleptic Gregorian dates, years 0001–9999, with no Date/timezone normalization. */
function makeDay(year: number, month: number, day: number): LocalDay {
  let ordinal = daysBeforeYear(year) + day - 1;
  for (let m = 1; m < month; m++) ordinal += monthLength(year, m);
  return { year, month, day, ordinal };
}
function parseDay(value: unknown): LocalDay | null {
  if (typeof value !== "string" || value.length !== 10) return null;
  const match = DATE.exec(value);
  if (!match) return null;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  if (year < 1 || year > MAX_YEAR || month < 1 || month > 12 ||
      day < 1 || day > monthLength(year, month)) return null;
  return makeDay(year, month, day);
}
function dayString(day: LocalDay): string {
  return [day.year.toString().padStart(4, "0"),
    day.month.toString().padStart(2, "0"), day.day.toString().padStart(2, "0")].join("-");
}
function ordinalDay(ordinal: number): LocalDay | null {
  if (!Number.isInteger(ordinal) || ordinal < 0 || ordinal > MAX_ORDINAL) return null;
  // Binary search year boundaries, then at most twelve month lengths. No linear scan
  // proportional to a long missed period or dependence on environment date rules.
  let lo = 1, hi = MAX_YEAR;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (daysBeforeYear(mid) <= ordinal) lo = mid;
    else hi = mid - 1;
  }
  let remaining = ordinal - daysBeforeYear(lo);
  let month = 1;
  while (remaining >= monthLength(lo, month)) {
    remaining -= monthLength(lo, month);
    month++;
  }
  return { year: lo, month, day: remaining + 1, ordinal };
}
type EnabledCadence = "weekly" | "monthly";
function monthIndex(day: LocalDay): number {
  return (day.year - 1) * 12 + day.month - 1;
}
function occurrence(anchor: LocalDay, cadence: EnabledCadence, index: number): LocalDay | null {
  if (!Number.isSafeInteger(index) || index < 0) return null;
  if (cadence === "weekly") return ordinalDay(anchor.ordinal + 7 * index);
  const absoluteMonth = monthIndex(anchor) + index;
  if (absoluteMonth >= MAX_YEAR * 12) return null;
  const year = Math.floor(absoluteMonth / 12) + 1;
  const month = absoluteMonth % 12 + 1;
  return makeDay(year, month, Math.min(anchor.day, monthLength(year, month)));
}
/** Index of most recent occurrence at/before day, or -1 if not yet started. */
function currentIndex(anchor: LocalDay, cadence: EnabledCadence, day: LocalDay): number {
  if (day.ordinal < anchor.ordinal) return -1;
  if (cadence === "weekly") return Math.floor((day.ordinal - anchor.ordinal) / 7);
  const candidate = monthIndex(day) - monthIndex(anchor);
  const latest = occurrence(anchor, cadence, candidate);
  return latest && latest.ordinal <= day.ordinal ? candidate : candidate - 1;
}

/** Reject additional properties and accessors instead of silently consuming ambiguous state. */
function record(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length || !fields.every((key) => keys.includes(key))) return false;
  return fields.every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor !== undefined && "value" in descriptor && descriptor.enumerable;
  });
}
type ValidPreference =
  | { cadence: "off" }
  | { cadence: EnabledCadence; anchor: LocalDay; acknowledgedIndex: number; acknowledgedDay: LocalDay | null };
function outcome(value: unknown): value is ShoppingAcknowledgementOutcome {
  return value === "reviewed" || value === "dismissed";
}
function validatePreference(value: unknown): ValidPreference | null {
  if (record(value, ["cadence"]) && value.cadence === "off") return { cadence: "off" };
  if (!record(value, ["cadence", "firstReviewOn", "lastAcknowledgement"])) return null;
  const cadence = value.cadence;
  if (cadence !== "weekly" && cadence !== "monthly") return null;
  const anchor = parseDay(value.firstReviewOn);
  if (!anchor) return null;
  const ack = value.lastAcknowledgement;
  if (ack === null) return { cadence, anchor, acknowledgedIndex: -1, acknowledgedDay: null };
  if (!record(ack, ["dueOn", "acknowledgedOn", "outcome"]) || !outcome(ack.outcome)) return null;
  const ackDue = parseDay(ack.dueOn), ackDay = parseDay(ack.acknowledgedOn);
  if (!ackDue || !ackDay || ackDue.ordinal > ackDay.ordinal) return null;
  const index = currentIndex(anchor, cadence, ackDay);
  const due = occurrence(anchor, cadence, index);
  // An acknowledgement is valid only for the period actually due on its recorded day.
  // A mismatched, future, pre-anchor or obsolete period cannot consume a real reminder.
  if (!due || due.ordinal !== ackDue.ordinal) return null;
  return { cadence, anchor, acknowledgedIndex: index, acknowledgedDay: ackDay };
}

export function defaultShoppingAlertPreference(): ShoppingAlertPreference {
  return { cadence: "off" };
}

/**
 * Explicit opt-in/reconfiguration starts a new schedule unless the caller keeps
 * the existing one. Preserve an unchanged active preference (including its
 * acknowledgement) across ordinary renders; only reset it on deliberate user
 * reconfiguration. This function grants no permission to notify.
 */
export function optInShoppingCadence(cadence: EnabledCadence, firstReviewOn: string): ShoppingAlertPreference | null {
  if ((cadence !== "weekly" && cadence !== "monthly") || !parseDay(firstReviewOn)) return null;
  return { cadence, firstReviewOn, lastAcknowledgement: null };
}

function evaluateValidatedCadence(pref: ValidPreference, asOf: string): ShoppingCadenceEvaluation {
  if (pref.cadence === "off") return { status: "disabled" };
  const day = parseDay(asOf);
  if (!day) return { status: "invalid" };
  // Refuse a rolled-back date before a recorded acknowledgement instead of replaying
  // older periods or replacing a higher-water-mark acknowledgement.
  if (pref.acknowledgedDay && day.ordinal < pref.acknowledgedDay.ordinal) return { status: "invalid" };
  const index = currentIndex(pref.anchor, pref.cadence, day);
  if (index < 0) return { status: "scheduled", nextOn: dayString(pref.anchor), reason: "before_first" };
  const due = occurrence(pref.anchor, pref.cadence, index);
  if (!due) return { status: "invalid" };
  const next = occurrence(pref.anchor, pref.cadence, index + 1);
  const nextOn = next ? dayString(next) : null;
  if (index <= pref.acknowledgedIndex) return { status: "scheduled", nextOn, reason: "acknowledged" };
  return { status: "due", dueOn: dayString(due), nextOn, overdue: day.ordinal > due.ordinal };
}
export function evaluateShoppingCadence(preference: ShoppingAlertPreference, asOf: string): ShoppingCadenceEvaluation {
  try {
    const pref = validatePreference(preference);
    return pref ? evaluateValidatedCadence(pref, asOf) : { status: "invalid" };
  } catch {
    return { status: "invalid" };
  }
}

/**
 * Explicit acknowledgement, using the due date rendered to the user as an expected ID.
 * A stale due date cannot consume another period. Caller must retain the returned
 * preference and fence account and preference-generation changes (including replacement
 * by a different schedule with the same due date); this function does not persist,
 * dispatch or notify.
 */
export function acknowledgeShoppingReview(
  preference: ShoppingAlertPreference,
  asOf: string,
  expectedDueOn: string,
  decision: ShoppingAcknowledgementOutcome,
): ShoppingAcknowledgementResult {
  if (!outcome(decision) || !parseDay(expectedDueOn)) return { status: "invalid" };
  try {
    // Work from one validated copy of the schedule, not a second read of caller-owned fields.
    const pref = validatePreference(preference);
    if (!pref) return { status: "invalid" };
    if (pref.cadence === "off") return { status: "disabled" };
    const evaluation = evaluateValidatedCadence(pref, asOf);
    if (evaluation.status === "invalid" || evaluation.status === "disabled") return evaluation;
    if (evaluation.status !== "due") return { status: "not_due" };
    if (evaluation.dueOn !== expectedDueOn) return { status: "stale" };
    return {
      status: "acknowledged",
      preference: {
        cadence: pref.cadence,
        firstReviewOn: dayString(pref.anchor),
        lastAcknowledgement: { dueOn: evaluation.dueOn, acknowledgedOn: asOf, outcome: decision },
      },
    };
  } catch {
    return { status: "invalid" };
  }
}

/**
 * Foreground preview only: run the real local category-gap engine exclusively when a
 * review is due. No invented retailer, price, availability, automatic consumption/purchase,
 * or background alert. Empty/unsupported inputs do not imply a complete wardrobe.
 */
export function evaluateDueShoppingReview(
  preference: ShoppingAlertPreference,
  asOf: string,
  wardrobe: readonly WardrobeItem[],
  profile: StyleProfile,
  context: OutfitContext,
): DueShoppingReview {
  const evaluation = evaluateShoppingCadence(preference, asOf);
  if (evaluation.status !== "due") return evaluation;
  let gaps: ShoppingGap[];
  try {
    gaps = recommendShoppingGaps(wardrobe, profile, context);
  } catch {
    return { status: "invalid" };
  }
  const { dueOn, nextOn, overdue } = evaluation;
  return gaps.length > 0 ? { status: "ready", dueOn, nextOn, overdue, gaps }
    : { status: "no_recommendation", dueOn, nextOn, overdue, reason: "no_validated_gap_or_budget" };
}
