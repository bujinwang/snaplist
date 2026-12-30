import { recommendShoppingGaps } from "./engine";
import type { Category, OutfitContext, ShoppingGap, StyleProfile, WardrobeItem } from "./types";

/** Explicit synthetic examples, never verified retail products, inventory or quotes. */
export interface CatalogFixture {
  id: string;
  name: string;
  source: { kind: "synthetic_fixture"; label: string; observedOn: string };
  category: Category;
  color: string;
  styles: string[];
  occasions: string[];
  warmth: WardrobeItem["warmth"];
  brand: string;
  sizes: string[];
  regions: string[];
  currency: "CAD";
  priceCents: number;
  /** User-supplied example pairings, not inferred from product photos or listings. */
  compatibleOwnedItemIds: string[];
}

export interface CatalogCriteria {
  size?: string;
  region?: string;
  brands?: string[];
  requiredStyles?: string[];
  desiredStyles?: string[];
}

export interface CatalogMatch {
  candidate: CatalogFixture;
  gapCategory: Category;
  compatibleOwnedItemIds: string[];
  matchedDesiredStyles: string[];
  gapCapCents: number;
  notice: "synthetic_example_not_verified_price_or_stock";
}
export type CatalogPreview =
  | { status: "invalid"; reason: "date" | "wardrobe" | "profile" | "context" | "criteria" | "catalogue" }
  | { status: "unsupported"; reason: "weather_outside_local_model" }
  | { status: "no_match"; reason: "no_validated_gap_or_budget" | "no_eligible_fixture"; staleCount: number; futureCount: number }
  | { status: "matched"; matches: CatalogMatch[]; totalExampleCents: number; staleCount: number; futureCount: number;
      notice: "one_example_per_gap_not_a_cart_or_purchase" };

const CATEGORIES: readonly Category[] = ["top", "bottom", "dress", "outerwear", "shoes", "bag", "accessory"];
const MAX_FIXTURES = 500;
const MAX_ITEMS = 1000;
const MAX_AGE_DAYS = 30;
const LIMIT_TAGS = 32;
const norm = (s: string) => s.trim().toLowerCase();
const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const any = new Set(["", "any", "all", "none", "no preference"]);
const unspecified = new Set([...any, "unknown", "n/a"]);

function record(value: unknown, allowed: readonly string[], required: readonly string[] = allowed): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return null;
  const out: Record<string, unknown> = Object.create(null);
  for (const k of Reflect.ownKeys(value)) {
    if (typeof k !== "string" || !allowed.includes(k)) return null;
    const d = Object.getOwnPropertyDescriptor(value, k);
    if (!d || !("value" in d) || !d.enumerable) return null;
    out[k] = d.value;
  }
  return required.every((k) => Object.prototype.hasOwnProperty.call(out, k)) ? out : null;
}
function text(value: unknown, max = 80): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max
    && !/[\x00-\x1f\x7f-\x9f]/.test(value);
}
function id(value: unknown): value is string {
  return text(value, 128) && value.trim() === value;
}
function dense(value: unknown, max: number): unknown[] | null {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > max
      || Reflect.ownKeys(value).length !== value.length + 1) return null;
  const result = [];
  for (let i = 0; i < value.length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (!d || !("value" in d) || !d.enumerable) return null;
    result.push(d.value);
  }
  return result;
}
function tags(value: unknown, max = LIMIT_TAGS, explicit = false): string[] | null {
  const raw = dense(value, max);
  if (!raw) return null;
  const result: string[] = [];
  for (const v of raw) {
    if (!text(v)) return null;
    const tag = norm(v);
    if (explicit && (unspecified.has(tag) || result.includes(tag))) return null;
    result.push(tag);
  }
  return result;
}
function category(v: unknown): v is Category { return CATEGORIES.some(c => c === v); }
function warmth(v: unknown): v is WardrobeItem["warmth"] { return v === 0 || v === 1 || v === 2 || v === 3; }
function validColor(v: unknown): v is string { return text(v) && !unspecified.has(norm(v)); }

/** Date arithmetic only on explicit Gregorian YYYY-MM-DD, never system date/timezone. */
function day(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const [y, m, d] = value.split("-").map(Number);
  if (!y || !m || !d || m > 12 || d > 31) return null;
  const date = new Date(0);
  date.setUTCFullYear(y, m - 1, d);
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d) return null;
  return date.getTime() / 86400000;
}

function fixture(value: unknown): CatalogFixture | null {
  const r = record(value, ["id", "name", "source", "category", "color", "styles", "occasions", "warmth", "brand", "sizes", "regions", "currency", "priceCents", "compatibleOwnedItemIds"]);
  if (!r || !id(r.id) || !text(r.name, 120) || !category(r.category) || !validColor(r.color) || !warmth(r.warmth)
      || !text(r.brand) || unspecified.has(norm(r.brand)) || r.currency !== "CAD"
      || typeof r.priceCents !== "number" || !Number.isSafeInteger(r.priceCents) || r.priceCents <= 0
      || r.priceCents > 100_000_000) return null;
  const source = record(r.source, ["kind", "label", "observedOn"]);
  if (!source || source.kind !== "synthetic_fixture" || !text(source.label)
      || typeof source.observedOn !== "string" || day(source.observedOn) === null) return null;
  const styles = tags(r.styles, LIMIT_TAGS, true), occasions = tags(r.occasions, LIMIT_TAGS, true), sizes = tags(r.sizes, LIMIT_TAGS, true), regions = tags(r.regions, LIMIT_TAGS, true);
  const owned = dense(r.compatibleOwnedItemIds, 8);
  if (!styles || !occasions || !sizes || !regions || !owned || !owned.length || !owned.every(id)
      || new Set(owned).size !== owned.length) return null;
  return { id: r.id, name: r.name.trim(), source: { kind: "synthetic_fixture", label: source.label.trim(), observedOn: source.observedOn },
    category: r.category, color: norm(r.color), styles, occasions, warmth: r.warmth, brand: r.brand.trim(),
    sizes, regions, currency: "CAD", priceCents: r.priceCents, compatibleOwnedItemIds: owned };
}
function readCriteria(value: unknown): CatalogCriteria | null {
  const r = record(value, ["size", "region", "brands", "requiredStyles", "desiredStyles"], []);
  if (!r) return null;
  const result: CatalogCriteria = {};
  for (const key of ["size", "region"] as const) if (Object.prototype.hasOwnProperty.call(r, key)) {
    const v = r[key];
    if (!text(v) || unspecified.has(norm(v))) return null;
    result[key] = norm(v);
  }
  for (const key of ["brands", "requiredStyles", "desiredStyles"] as const) if (Object.prototype.hasOwnProperty.call(r, key)) {
    const v = tags(r[key], LIMIT_TAGS, true);
    if (!v) return null;
    result[key] = v;
  }
  return result;
}
function readWardrobe(value: unknown): WardrobeItem[] | null {
  const raw = dense(value, MAX_ITEMS);
  if (!raw) return null;
  const result: WardrobeItem[] = [];
  for (const v of raw) {
    const r = record(v, ["id", "name", "category", "color", "warmth", "styles", "occasions", "available"]);
    if (!r || !id(r.id) || !text(r.name, 160) || !text(r.color) || !category(r.category) || !warmth(r.warmth)
        || typeof r.available !== "boolean") return null;
    const styles = tags(r.styles), occasions = tags(r.occasions);
    if (!styles || !occasions) return null;
    result.push({ id: r.id, name: r.name, category: r.category, color: norm(r.color), warmth: r.warmth, styles, occasions, available: r.available });
  }
  return result;
}
function readProfile(value: unknown): StyleProfile | null {
  const r = record(value, ["preferredColors", "preferredStyles", "avoidColors", "traditions", "favoriteCreators", "budgetCad"]);
  if (!r || typeof r.budgetCad !== "number" || !Number.isFinite(r.budgetCad) || r.budgetCad < 0 || r.budgetCad > 1_000_000) return null;
  const preferredColors = tags(r.preferredColors), preferredStyles = tags(r.preferredStyles), avoidColors = tags(r.avoidColors);
  const traditions = tags(r.traditions), favoriteCreators = tags(r.favoriteCreators);
  return preferredColors && preferredStyles && avoidColors && traditions && favoriteCreators
    ? { preferredColors, preferredStyles, avoidColors, traditions, favoriteCreators, budgetCad: r.budgetCad } : null;
}
function contextText(value: unknown): value is string { return value === "" || text(value); }
function readContext(value: unknown): OutfitContext | null {
  const r = record(value, ["occasion", "activity", "temperatureC", "precipitation", "dressCode"]);
  if (!r || !contextText(r.occasion) || !contextText(r.activity) || !contextText(r.dressCode)
      || typeof r.temperatureC !== "number" || !Number.isFinite(r.temperatureC)
      || (r.precipitation !== "none" && r.precipitation !== "snow" && r.precipitation !== "rain")) return null;
  return { occasion: norm(r.occasion), activity: norm(r.activity), dressCode: norm(r.dressCode),
    temperatureC: r.temperatureC, precipitation: r.precipitation };
}

/** Synthetic candidate metadata must satisfy the same hard weather and dress/avoid
 * constraints as the current local engine. This is NOT a safety or fit certification.
 * Keep this explicitly tested against engine qualification when its rules change. */
function eligible(candidate: CatalogFixture, profile: StyleProfile, context: OutfitContext, criteria: CatalogCriteria): boolean {
  const { category: c, warmth: w, color, styles, occasions } = candidate;
  const t = context.temperatureC;
  if (profile.avoidColors.includes(color)) return false;
  if (!any.has(context.dressCode) && ![...styles, ...occasions].some(s => [context.dressCode, "any", "all"].includes(s))) return false;
  if (["top", "bottom", "dress", "shoes"].includes(c) && ((t <= 0 && w < 2) || (t >= 25 && w > 1))) return false;
  if (c === "outerwear" && (w < (t <= 0 ? 3 : t <= 10 ? 2 : 0) || (t >= 25 && w > 1))) return false;
  if ((c === "outerwear" || c === "shoes") && context.precipitation !== "none"
      && ![...styles, ...occasions].some(s => s === "waterproof" || s === (context.precipitation === "snow" ? "snow-ready" : "rain-ready"))) return false;
  return (!criteria.size || candidate.sizes.includes(criteria.size))
    && (!criteria.region || candidate.regions.includes(criteria.region))
    && (!criteria.brands?.length || criteria.brands.includes(norm(candidate.brand)))
    && (criteria.requiredStyles ?? []).every(s => styles.includes(s));
}

/** The current engine's per-gap CAD share is already whole cents. Read its decimal
 * representation without binary multiplication rounding, never increase the cap. */
function cents(gap: ShoppingGap): number {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(gap.budgetCad));
  return match ? Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0")) : 0;
}
/** Coarse metadata duplicate only; does not claim visual equivalence or fit.
 * An unavailable owned entry still blocks identical metadata for buying advice. */
function fingerprint(item: Pick<WardrobeItem, "category" | "color" | "styles">): string {
  return JSON.stringify([item.category, norm(item.color), [...new Set(item.styles.map(norm))].sort(cmp)]);
}

/** The caller supplies only the current session's scoped actual wardrobe. Recompute
 * gaps; no caller-supplied gap can override the engine. Never add fixtures to that
 * wardrobe, manufacture products, navigate, reserve, notify, or purchase.
 * Result is a bounded example set, one per gap, not a retailer list/cart/stock quote. */
export function previewCatalogMatches(catalogue: readonly CatalogFixture[], criteriaInput: CatalogCriteria,
  asOf: string, ownedWardrobe: readonly WardrobeItem[], profileInput: StyleProfile, contextInput: OutfitContext): CatalogPreview {
  const asOfDay = day(asOf);
  if (asOfDay === null) return { status: "invalid", reason: "date" };
  const wardrobe = readWardrobe(ownedWardrobe);
  if (!wardrobe) return { status: "invalid", reason: "wardrobe" };
  const profile = readProfile(profileInput);
  if (!profile) return { status: "invalid", reason: "profile" };
  const context = readContext(contextInput);
  if (!context) return { status: "invalid", reason: "context" };
  if (context.temperatureC < -25 || context.temperatureC > 40) return { status: "unsupported", reason: "weather_outside_local_model" };
  const criteria = readCriteria(criteriaInput);
  if (!criteria) return { status: "invalid", reason: "criteria" };
  const raw = dense(catalogue, MAX_FIXTURES);
  if (!raw) return { status: "invalid", reason: "catalogue" };
  const fixtures: CatalogFixture[] = [];
  for (const v of raw) {
    const f = fixture(v);
    if (!f) return { status: "invalid", reason: "catalogue" };
    fixtures.push(f);
  }
  // Future dates are not valid evidence; out-of-window examples remain explicitly stale.
  const recent = fixtures.filter(f => {
    const age = asOfDay - day(f.source.observedOn)!;
    return age >= 0 && age <= MAX_AGE_DAYS;
  });
  const futureCount = fixtures.filter(f => day(f.source.observedOn)! > asOfDay).length;
  const staleCount = fixtures.length - recent.length - futureCount;
  const gaps = recommendShoppingGaps(wardrobe, profile, context);
  if (!gaps.length) return { status: "no_match", reason: "no_validated_gap_or_budget", staleCount, futureCount };
  const counts = new Map<string, number>();
  for (const f of fixtures) counts.set(f.id, (counts.get(f.id) ?? 0) + 1);
  const ownedFingerprints = new Set(wardrobe.map(fingerprint));
  const ownedIds = new Set(wardrobe.map(i => i.id));
  const matches: CatalogMatch[] = [];
  for (const gap of gaps) {
    const cap = cents(gap);
    const options = recent.filter(f => counts.get(f.id) === 1 && !ownedIds.has(f.id) && f.category === gap.category && f.priceCents <= cap
      && !ownedFingerprints.has(fingerprint(f)) && f.compatibleOwnedItemIds.every(id => gap.compatibleItemIds.includes(id))
      && eligible(f, profile, context, criteria)).map(candidate => ({
        candidate,
        gapCategory: gap.category,
        compatibleOwnedItemIds: candidate.compatibleOwnedItemIds.slice().sort(cmp),
        matchedDesiredStyles: (criteria.desiredStyles ?? []).filter(s => candidate.styles.includes(s)),
        gapCapCents: cap,
        notice: "synthetic_example_not_verified_price_or_stock" as const,
      }));
    options.sort((a, b) => b.matchedDesiredStyles.length - a.matchedDesiredStyles.length
      || Number(profile.preferredColors.includes(b.candidate.color)) - Number(profile.preferredColors.includes(a.candidate.color))
      || a.candidate.priceCents - b.candidate.priceCents || cmp(a.candidate.id, b.candidate.id));
    // One recommendation per gap avoids presenting duplicates or an over-budget set.
    if (options[0]) matches.push(options[0]);
  }
  if (!matches.length) return { status: "no_match", reason: "no_eligible_fixture", staleCount, futureCount };
  return { status: "matched", matches, totalExampleCents: matches.reduce((sum, m) => sum + m.candidate.priceCents, 0),
    staleCount, futureCount, notice: "one_example_per_gap_not_a_cart_or_purchase" };
}
