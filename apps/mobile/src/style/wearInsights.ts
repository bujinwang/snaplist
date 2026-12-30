import type { Category, WardrobeItem } from "./types";

/** Bounded, explicit local wear log; no account, provider, storage, calendar or clock access. */
export const MAX_WEAR_DAYS = 3660;
export const MAX_ITEMS_PER_WEAR_DAY = 24;
export const MAX_INSIGHT_WARDROBE_ITEMS = 5000;
const MAX_LABEL_LENGTH = 160;
const MAX_ID_LENGTH = 128;
const CATEGORIES: readonly Category[] = ["top", "bottom", "dress", "outerwear", "shoes", "bag", "accessory"];

export interface WearItemSnapshot {
  /** Permanent garment ID scoped to its owner. Never recycle this ID after archive/removal. */
  itemId: string;
  name: string;
  category: Category;
  color: string;
}

/** User explicitly logged these items on this day. They need not form one entire outfit. */
export interface WearRecord {
  day: string;
  items: WearItemSnapshot[];
}

export interface WearCost {
  itemId: string;
  /** Explicit customer-entered CAD cost. Never guessed from name, brand or current retail price. */
  costCad: number;
}

export interface WearRange {
  fromDay: string;
  toDay: string;
}

export type WearRecordResult =
  | { ok: true; history: WearRecord[] }
  | { ok: false; reason: string; history: readonly WearRecord[] };

export interface WearItemInsight extends WearItemSnapshot {
  currentlyOwned: boolean;
  /** Null means the item is absent from the supplied current wardrobe. */
  currentlyAvailable: boolean | null;
  recordedWears: number;
  lastRecordedDay: string | null;
  /** Acquisition cost divided by recorded wears within the requested range, rounded to cents. */
  costPerRecordedWearCad: number | null;
}

export interface WearInsightSummary {
  range: WearRange;
  loggedDays: number;
  /** Count of item/day records, NOT actual frequency of physical wear. */
  totalRecordedItemWears: number;
  items: WearItemInsight[];
  /** Current items with no recorded wear in the specified range; not proof of non-use. */
  unloggedCurrentItemIds: string[];
}

const lexicalCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const isId = (value: unknown): value is string => typeof value === "string"
  && value.length > 0 && value.length <= MAX_ID_LENGTH && value === value.trim();
const isLabel = (value: unknown): value is string => typeof value === "string"
  && value.trim().length > 0 && value.length <= MAX_LABEL_LENGTH;
const isCategory = (value: unknown): value is Category => CATEGORIES.some((category) => category === value);

/** Unlike Array.every, this check does not skip sparse/inherited slots. */
function isDenseArray(value: unknown, max: number): value is unknown[] {
  if (!Array.isArray(value) || value.length > max) return false;
  for (let i = 0; i < value.length; i++) if (!Object.prototype.hasOwnProperty.call(value, i)) return false;
  return true;
}

function isStringArray(value: unknown): value is string[] {
  return isDenseArray(value, 1000) && value.every((entry) => typeof entry === "string");
}

/** A real Gregorian civil day, not a UTC conversion or ambient today's date. */
function isDay(value: unknown): value is string {
  if (typeof value !== "string" || value.length !== 10) return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysPerMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const maximum = daysPerMonth[month - 1];
  return maximum !== undefined && day <= maximum;
}

function readWardrobe(value: unknown): Map<string, WardrobeItem> | null {
  if (!isDenseArray(value, MAX_INSIGHT_WARDROBE_ITEMS)) return null;
  const byId = new Map<string, WardrobeItem>();
  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object") return null;
    const item = candidate as Partial<WardrobeItem>;
    if (!isId(item.id) || byId.has(item.id) || !isLabel(item.name) || !isCategory(item.category)
        || !isLabel(item.color) || typeof item.available !== "boolean"
        || item.warmth === undefined || ![0, 1, 2, 3].includes(item.warmth)
        || !isStringArray(item.styles) || !isStringArray(item.occasions)) return null;
    byId.set(item.id, item as WardrobeItem);
  }
  return byId;
}

function isSnapshot(value: unknown): value is WearItemSnapshot {
  if (!value || typeof value !== "object") return false;
  const item = value as Partial<WearItemSnapshot>;
  return isId(item.itemId) && isLabel(item.name) && isCategory(item.category) && isLabel(item.color);
}

function readHistory(value: unknown): readonly WearRecord[] | null {
  if (!isDenseArray(value, MAX_WEAR_DAYS)) return null;
  const seenDays = new Set<string>();
  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object") return null;
    const record = candidate as Partial<WearRecord>;
    if (!isDay(record.day) || seenDays.has(record.day)
        || !isDenseArray(record.items, MAX_ITEMS_PER_WEAR_DAY) || record.items.length === 0) return null;
    const seenItems = new Set<string>();
    for (const item of record.items) {
      if (!isSnapshot(item) || seenItems.has(item.itemId)) return null;
      seenItems.add(item.itemId);
    }
    seenDays.add(record.day);
  }
  return value as WearRecord[];
}

function snapshot(item: WardrobeItem): WearItemSnapshot {
  return { itemId: item.id, name: item.name, category: item.category, color: item.color };
}

function copyRecord(record: WearRecord): WearRecord {
  // Whitelist historical labels; never copy additional profile or provider data.
  return { day: record.day, items: record.items.map(({ itemId, name, category, color }) => ({ itemId, name, category, color })) };
}

/**
 * Record one deliberately selected set of owned, currently available items for a civil day.
 * A duplicate day is not replaced or merged silently (multiple events/day can be a later feature).
 * The caller supplies the scoped wardrobe snapshot and history; this helper is not identity proof.
 * Callers must keep garment IDs permanent and never reuse a removed/archived item ID for a
 * different garment within that owner's wardrobe. Historical labels are copied, not linked
 * to mutable or later-removed wardrobe records.
 */
export function recordWear(
  wardrobe: readonly WardrobeItem[], history: readonly WearRecord[], day: string, itemIds: readonly string[],
): WearRecordResult {
  const failure = (reason: string): WearRecordResult => ({ ok: false, reason, history });
  if (!isDay(day)) return failure("Choose a valid YYYY-MM-DD calendar day.");
  const byId = readWardrobe(wardrobe);
  const previous = readHistory(history);
  if (!byId || !previous) return failure("The wardrobe or recorded history is malformed or exceeds local limits.");
  if (previous.some((record) => record.day === day)) return failure("A wear log already exists for this day; nothing was replaced.");
  if (previous.length >= MAX_WEAR_DAYS) return failure("The local wear-history limit is reached; nothing was removed.");
  if (!isDenseArray(itemIds, MAX_ITEMS_PER_WEAR_DAY) || itemIds.length === 0) return failure("Choose at least one item within the daily entry limit.");
  const seen = new Set<string>();
  const selected: WearItemSnapshot[] = [];
  for (const id of itemIds) {
    if (!isId(id) || seen.has(id)) return failure("Selected items must have distinct, valid IDs.");
    const item = byId.get(id);
    if (!item || !item.available) return failure("A selected item is absent or unavailable in this wardrobe snapshot.");
    seen.add(id);
    selected.push(snapshot(item));
  }
  return { ok: true, history: [...previous.map(copyRecord), { day, items: selected }]
    .sort((a, b) => lexicalCompare(a.day, b.day)) };
}

function readRange(value: unknown): WearRange | null {
  if (!value || typeof value !== "object") return null;
  const range = value as Partial<WearRange>;
  if (!isDay(range.fromDay) || !isDay(range.toDay) || range.fromDay > range.toDay) return null;
  return { fromDay: range.fromDay, toDay: range.toDay };
}

/** CAD cost must be explicitly entered, finite, nonnegative, and at most two decimal places. */
function cadCents(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(value));
  if (!match || match[1] === undefined) return null;
  const whole = Number(match[1]);
  const fraction = Number((match[2] ?? "").padEnd(2, "0"));
  const cents = whole * 100 + fraction;
  return Number.isSafeInteger(whole) && Number.isSafeInteger(cents) ? cents : null;
}

/** Integer-cent quotient/remainder avoids mis-rounding near Number.MAX_SAFE_INTEGER. */
function roundedCostPerRecordedWear(cents: number, recordedWears: number): number {
  // Both operands are validated nonnegative safe integers; recordedWears is 1..MAX_WEAR_DAYS.
  // Subtract the exact integer remainder first so division has an integral quotient. The
  // half-up comparison has small operands (remainder < recordedWears) and cannot overflow.
  const remainder = cents % recordedWears;
  const quotient = (cents - remainder) / recordedWears;
  return (quotient + (2 * remainder >= recordedWears ? 1 : 0)) / 100;
}

function readCosts(value: unknown): Map<string, number> {
  const costs = new Map<string, number>();
  // Bad optional cost records cannot make otherwise valid wear history unusable. Treat as unknown.
  if (!isDenseArray(value, MAX_INSIGHT_WARDROBE_ITEMS)) return costs;
  const seen = new Set<string>();
  for (const candidate of value) {
    if (!candidate || typeof candidate !== "object") continue;
    const record = candidate as Partial<WearCost>;
    if (!isId(record.itemId)) continue;
    if (seen.has(record.itemId)) { costs.delete(record.itemId); continue; }
    seen.add(record.itemId);
    const cents = cadCents(record.costCad);
    if (cents !== null) costs.set(record.itemId, cents);
  }
  return costs;
}

/**
 * Summarize only recorded item/day selections in an inclusive, explicitly chosen range.
 * No log means no recorded wear, never proof that a garment is unused, unwanted or for sale.
 * History-only items keep their last applicable saved label rather than borrowing a new current item.
 * This relies on stable, owner-scoped garment IDs never being recycled for different garments.
 * Invalid history/current snapshot/range yields null, not misleading zeroes.
 */
export function summarizeWear(
  wardrobe: readonly WardrobeItem[], history: readonly WearRecord[], range: WearRange, costs?: readonly WearCost[],
): WearInsightSummary | null {
  const byId = readWardrobe(wardrobe);
  const previous = readHistory(history);
  const selectedRange = readRange(range);
  if (!byId || !previous || !selectedRange) return null;
  const explicitCosts = readCosts(costs);
  const within = previous.filter((record) => record.day >= selectedRange.fromDay && record.day <= selectedRange.toDay)
    .sort((a, b) => lexicalCompare(a.day, b.day));
  const rows = new Map<string, WearItemInsight>();
  for (const item of byId.values()) {
    rows.set(item.id, { ...snapshot(item), currentlyOwned: true, currentlyAvailable: item.available,
      recordedWears: 0, lastRecordedDay: null, costPerRecordedWearCad: null });
  }
  let totalRecordedItemWears = 0;
  for (const record of within) {
    for (const logged of record.items) {
      totalRecordedItemWears++;
      const existing = rows.get(logged.itemId);
      const nextWearCount = (existing?.recordedWears ?? 0) + 1;
      if (existing?.currentlyOwned) {
        // The current row uses current labels; raw WearRecord retains original historical labels.
        rows.set(logged.itemId, { ...existing, recordedWears: nextWearCount, lastRecordedDay: record.day });
      } else {
        const { itemId, name, category, color } = logged;
        rows.set(itemId, { itemId, name, category, color, currentlyOwned: false, currentlyAvailable: null,
          recordedWears: nextWearCount, lastRecordedDay: record.day, costPerRecordedWearCad: null });
      }
    }
  }
  const items = [...rows.values()].map((row) => {
    const cents = explicitCosts.get(row.itemId);
    return { ...row, costPerRecordedWearCad: cents !== undefined && row.recordedWears > 0
      ? roundedCostPerRecordedWear(cents, row.recordedWears) : null };
  }).sort((a, b) => b.recordedWears - a.recordedWears || lexicalCompare(a.itemId, b.itemId));
  const unloggedCurrentItemIds = items.filter((row) => row.currentlyOwned && row.recordedWears === 0)
    .map((row) => row.itemId).sort(lexicalCompare);
  return { range: selectedRange, loggedDays: within.length, totalRecordedItemWears, items, unloggedCurrentItemIds };
}
