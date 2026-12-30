import { recommendOutfits } from "./engine";
import type { Category, Outfit, OutfitContext, StyleProfile, WardrobeItem } from "./types";

/** Session-only notes supplied by the user. The labels are not evidence of anybody's style,
 * cultural identity, religious affiliation, endorsement, or public fashion facts. */
export interface StyleReference {
  id: string;
  label: string;
  creatorLabel?: string;
  cultureLabel?: string;
  traditionLabel?: string;
  colors: string[];
  styles: string[];
  categories: Category[];
  occasions: string[];
}

export type ReferenceTrait = { kind: "color" | "style" | "category" | "occasion"; value: string };
export interface ReferenceLook {
  /** Engine score is intentionally omitted: candidate queries used different soft preferences. */
  outfit: Pick<Outfit, "id" | "itemIds" | "reason">;
  matched: ReferenceTrait[];
  missing: ReferenceTrait[];
}
export type InspirationPreview =
  | { status: "invalid"; reason: "reference" | "wardrobe" | "profile" | "context" }
  | { status: "unsupported"; reason: "weather_outside_local_model" }
  | { status: "no_match"; reason: "no_eligible_look" | "no_matching_candidate"; missing: ReferenceTrait[] }
  | { status: "matched"; looks: ReferenceLook[]; limitation: "bounded_local_metadata_match" };

const CATEGORIES: readonly Category[] = ["top", "bottom", "dress", "outerwear", "shoes", "bag", "accessory"];
const MAX_REFERENCES = 50;
const MAX_ITEMS = 1000;
const MAX_TAGS = 32;
const MAX_TRAITS = 12;
const norm = (s: string) => s.trim().toLowerCase();
const cmp = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function record(input: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const proto = Object.getPrototypeOf(input);
  if (proto !== null && proto !== Object.prototype) return null;
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== "string" || !keys.includes(key)) return null;
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) return null;
    out[key] = descriptor.value;
  }
  return out;
}

function string(input: unknown, max = 80): input is string {
  return typeof input === "string" && input.trim().length > 0 && input.length <= max
    && !/[\x00-\x1f\x7f-\x9f]/.test(input);
}

function array(input: unknown, max: number): unknown[] | null {
  if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype || input.length > max
      || Reflect.ownKeys(input).length !== input.length + 1) return null;
  const out: unknown[] = [];
  for (let i = 0; i < input.length; i++) {
    const d = Object.getOwnPropertyDescriptor(input, String(i));
    if (!d || !("value" in d) || !d.enumerable) return null;
    out.push(d.value);
  }
  return out;
}

const placeholders = new Set(["any", "all", "none", "unknown", "no preference"]);
function tags(input: unknown, limit: number, traits = false): string[] | null {
  const raw = array(input, limit);
  if (!raw) return null;
  const result: string[] = [];
  for (const value of raw) {
    if (!string(value)) return null;
    const tag = norm(value);
    if (traits && (placeholders.has(tag) || result.includes(tag))) return null;
    result.push(tag);
  }
  return result;
}

function validId(value: unknown): value is string {
  return string(value, 128) && value.trim() === value;
}
function category(value: unknown): value is Category {
  return CATEGORIES.some((c) => c === value);
}

/** Validate and copy explicit values; a label without traits is not a match specification.
 * No URL, media, external ID or inferred attributes are accepted as structured fields. */
export function createStyleReference(input: unknown): StyleReference | null {
  const r = record(input, ["id", "label", "creatorLabel", "cultureLabel", "traditionLabel", "colors", "styles", "categories", "occasions"]);
  if (!r || !validId(r.id) || !string(r.label)) return null;
  const colors = tags(r.colors, MAX_TRAITS, true);
  const styles = tags(r.styles, MAX_TRAITS, true);
  const occasions = tags(r.occasions, MAX_TRAITS, true);
  const categories = array(r.categories, CATEGORIES.length);
  if (!colors || !styles || !occasions || !categories || !categories.every(category)
      || new Set(categories).size !== categories.length
      || colors.length + styles.length + categories.length + occasions.length === 0) return null;
  const optional = {} as Pick<StyleReference, "creatorLabel" | "cultureLabel" | "traditionLabel">;
  for (const key of ["creatorLabel", "cultureLabel", "traditionLabel"] as const) {
    if (Object.prototype.hasOwnProperty.call(r, key)) {
      const value = r[key];
      if (!string(value)) return null;
      optional[key] = value.trim();
    }
  }
  return { id: r.id, label: r.label.trim(), ...optional, colors, styles, categories, occasions };
}

/** Pure in-memory library operations. Callers keep this in the current session only,
 * clear on account change, and never infer subjects from IDs or persist labels. */
function validateLibrary(input: unknown): StyleReference[] | null {
  const raw = array(input, MAX_REFERENCES);
  if (!raw) return null;
  const result: StyleReference[] = [];
  for (const entry of raw) {
    const reference = createStyleReference(entry);
    if (!reference || result.some((r) => r.id === reference.id)) return null;
    result.push(reference);
  }
  return result;
}

export function upsertStyleReference(library: readonly StyleReference[], input: unknown): StyleReference[] | null {
  const existing = validateLibrary(library);
  const reference = createStyleReference(input);
  if (!existing || !reference) return null;
  const index = existing.findIndex((r) => r.id === reference.id);
  if (index < 0) {
    if (existing.length === MAX_REFERENCES) return null;
    return [...existing, reference];
  }
  existing[index] = reference;
  return existing;
}

export function removeStyleReference(library: readonly StyleReference[], id: string): StyleReference[] | null {
  const existing = validateLibrary(library);
  return existing && validId(id) ? existing.filter((r) => r.id !== id) : null;
}

function copyWardrobe(input: unknown): WardrobeItem[] | null {
  const raw = array(input, MAX_ITEMS);
  if (!raw) return null;
  const result: WardrobeItem[] = [];
  for (const entry of raw) {
    const r = record(entry, ["id", "name", "category", "color", "warmth", "styles", "occasions", "available"]);
    if (!r || !validId(r.id) || !string(r.name, 160) || !category(r.category) || !string(r.color)
        || (r.warmth !== 0 && r.warmth !== 1 && r.warmth !== 2 && r.warmth !== 3)
        || typeof r.available !== "boolean") return null;
    const styles = tags(r.styles, MAX_TAGS), occasions = tags(r.occasions, MAX_TAGS);
    if (!styles || !occasions) return null;
    result.push({ id: r.id, name: r.name, category: r.category, color: norm(r.color), warmth: r.warmth,
      styles, occasions, available: r.available });
  }
  return result;
}

function copyProfile(input: unknown): StyleProfile | null {
  const r = record(input, ["preferredColors", "preferredStyles", "avoidColors", "traditions", "favoriteCreators", "budgetCad"]);
  if (!r || typeof r.budgetCad !== "number" || !Number.isFinite(r.budgetCad) || r.budgetCad < 0) return null;
  const preferredColors = tags(r.preferredColors, MAX_TAGS), preferredStyles = tags(r.preferredStyles, MAX_TAGS);
  const avoidColors = tags(r.avoidColors, MAX_TAGS), traditions = tags(r.traditions, MAX_TAGS);
  const favoriteCreators = tags(r.favoriteCreators, MAX_TAGS);
  return preferredColors && preferredStyles && avoidColors && traditions && favoriteCreators
    ? { preferredColors, preferredStyles, avoidColors, traditions, favoriteCreators, budgetCad: r.budgetCad } : null;
}

function contextText(value: unknown): value is string {
  return value === "" || string(value);
}
function copyContext(input: unknown): OutfitContext | null {
  const r = record(input, ["occasion", "activity", "temperatureC", "precipitation", "dressCode"]);
  if (!r || !contextText(r.occasion) || !contextText(r.activity) || !contextText(r.dressCode)
    || typeof r.temperatureC !== "number" || !Number.isFinite(r.temperatureC)
    || (r.precipitation !== "none" && r.precipitation !== "rain" && r.precipitation !== "snow")) return null;
  return { occasion: r.occasion, activity: r.activity, dressCode: r.dressCode,
    temperatureC: r.temperatureC, precipitation: r.precipitation };
}

function traits(reference: StyleReference): ReferenceTrait[] {
  return [
    ...reference.colors.map((value): ReferenceTrait => ({ kind: "color", value })),
    ...reference.styles.map((value): ReferenceTrait => ({ kind: "style", value })),
    ...reference.categories.map((value): ReferenceTrait => ({ kind: "category", value })),
    ...reference.occasions.map((value): ReferenceTrait => ({ kind: "occasion", value })),
  ];
}
function matches(t: ReferenceTrait, item: WardrobeItem): boolean {
  switch (t.kind) {
    case "color": return t.value === item.color;
    case "style": return item.styles.includes(t.value);
    case "category": return t.value === item.category;
    case "occasion": return item.occasions.includes(t.value);
  }
}

/** Preview the bounded local engine's actual complete owned looks; not an exhaustive wardrobe
 * search and not a claim of style authenticity. Keep original avoids, weather, dress code,
 * activity, and occasion intact. Reference traits affect only candidate preferences/ranking.
 * No label is sent into the engine or matched to any name/identity. Explicit occasion/style
 * evidence is evaluated in its own metadata field even though the engine ranks merged tags. */
export function previewStyleReference(input: unknown, ownedWardrobe: readonly WardrobeItem[],
  originalProfile: StyleProfile, originalContext: OutfitContext): InspirationPreview {
  const reference = createStyleReference(input);
  if (!reference) return { status: "invalid", reason: "reference" };
  const wardrobe = copyWardrobe(ownedWardrobe);
  if (!wardrobe) return { status: "invalid", reason: "wardrobe" };
  const profile = copyProfile(originalProfile);
  if (!profile) return { status: "invalid", reason: "profile" };
  const context = copyContext(originalContext);
  if (!context) return { status: "invalid", reason: "context" };
  if (context.temperatureC < -25 || context.temperatureC > 40)
    return { status: "unsupported", reason: "weather_outside_local_model" };
  const requested = traits(reference);
  const biased: StyleProfile = {
    ...profile,
    preferredColors: [...new Set([...profile.preferredColors, ...reference.colors])],
    preferredStyles: [...new Set([...profile.preferredStyles, ...reference.styles, ...reference.occasions])],
  };

  // Preserve the engine as sole hard constraint authority. Add a bounded base-category
  // pass where meaningful, after removing every ambiguous ID in every candidate input.
  const counts = new Map<string, number>();
  for (const item of wardrobe) counts.set(item.id, (counts.get(item.id) ?? 0) + 1);
  const unique = wardrobe.filter((i) => counts.get(i.id) === 1);
  const byId = new Map(unique.map((i) => [i.id, i]));
  const candidates = new Map<string, Outfit>();
  for (const look of recommendOutfits(unique, profile, context)) candidates.set(look.id, look);
  const inputs = [unique];
  if (reference.categories.includes("dress"))
    inputs.push(unique.filter((item) => item.category !== "top" && item.category !== "bottom"));
  if (reference.categories.includes("top") || reference.categories.includes("bottom"))
    inputs.push(unique.filter((item) => item.category !== "dress"));
  for (const subset of inputs) {
    for (const look of recommendOutfits(subset, biased, context)) {
      if (!candidates.has(look.id)) candidates.set(look.id, look);
    }
  }
  if (!candidates.size) return { status: "no_match", reason: "no_eligible_look", missing: requested };
  const looks: ReferenceLook[] = [];
  for (const outfit of candidates.values()) {
    const selected = outfit.itemIds.map((id) => byId.get(id));
    const matched = requested.filter((t) => selected.some((item) => item && matches(t, item)));
    if (matched.length) looks.push({
      outfit: { id: outfit.id, itemIds: [...outfit.itemIds],
        reason: outfit.reason + " Candidate ranking may use both profile preferences and selected reference traits." },
      matched: matched.map((t) => ({ ...t })),
      missing: requested.filter((t) => !matched.includes(t)).map((t) => ({ ...t })),
    });
  }
  if (!looks.length) return { status: "no_match", reason: "no_matching_candidate", missing: requested };
  // Raw engine scores across profiles are not comparable; use exact trait coverage and
  // a stable ID tie-break rather than claiming a precision/personal-fit score.
  looks.sort((a, b) => b.matched.length - a.matched.length || cmp(a.outfit.id, b.outfit.id));
  return { status: "matched", looks: looks.slice(0, 3), limitation: "bounded_local_metadata_match" };
}
