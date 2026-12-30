import { recommendOutfits } from "./engine";
import type { Category, Outfit, OutfitContext, StyleProfile, WardrobeItem } from "./types";

const COLORS = ["black", "white", "gray", "grey", "navy", "beige", "cream", "brown", "blue", "green", "red", "pink", "purple", "yellow", "olive", "burgundy", "ivory"] as const;
const STYLES = ["classic", "minimal", "casual", "formal", "sporty", "layered", "relaxed", "tailored", "monochrome", "colorful"] as const;
type ColorTrait = typeof COLORS[number];
type StyleTrait = typeof STYLES[number];
const CATEGORIES: readonly Category[] = ["top", "bottom", "dress", "outerwear", "shoes", "bag", "accessory"];

export interface StyleRankingInput {
  wardrobe: readonly WardrobeItem[];
  profile: StyleProfile;
  context: OutfitContext;
  /** Caller must advance monotonically on every change, reset, session change, consent
   * change, or new request; never reuse a generation while responses may be in flight. */
  generation: number;
  /** Explicit opt-in for the limited ranking payload; not authorization for any provider. */
  allowModelRanking: boolean;
}
export interface StyleRankingCandidate {
  /** Ephemeral slot scoped to caller's generation; not a real outfit or wardrobe ID. */
  candidateId: string;
  matchedColors: ColorTrait[];
  matchedStyles: StyleTrait[];
}
/** Only this schema is eligible for provider transmission, subject to separate approval.
 * No free text, real item IDs, labels, actor, culture, creators, conditions or photos. */
export interface StyleRankingRequest {
  candidates: StyleRankingCandidate[];
}
export type StyleRankingResult = {
  source: "deterministic"; reason: "invalid_input" | "disabled" | "no_candidates" | "no_signal" | "stale" | "invalid_response"; looks: Outfit[];
} | {
  source: "validated_order"; reason: "candidate_order_only"; looks: Outfit[];
};
export interface PreparedStyleRanking {
  offlineLooks: Outfit[];
  request: StyleRankingRequest | null;
  /** Pass current local inputs and the response TO THIS request, not an unrelated reply.
   * Uses fresh deterministic candidates, rechecks consent, exact snapshot and generation.
   * Local closure must not be serialized to a provider. */
  resolve(current: StyleRankingInput, response: unknown): StyleRankingResult;
}

const own = (value: object, key: string) => Object.getOwnPropertyDescriptor(value, key);
function record(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return null;
  const actual = Reflect.ownKeys(value);
  if (actual.length !== keys.length) return null;
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const d = own(value, key);
    if (!d || !d.enumerable || !("value" in d)) return null;
    result[key] = d.value;
  }
  return result;
}
function array(value: unknown, limit: number): unknown[] | null {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > limit
    || Reflect.ownKeys(value).length !== value.length + 1) return null;
  const copied: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    const d = own(value, String(i));
    if (!d || !d.enumerable || !("value" in d)) return null;
    copied.push(d.value);
  }
  return copied;
}
function text(value: unknown, max: number, allowEmpty = false): value is string {
  return typeof value === "string" && value.length <= max && (allowEmpty || !!value.trim())
    && !/[\x00-\x1f\x7f-\x9f]/.test(value);
}
function strings(value: unknown): string[] | null {
  const entries = array(value, 32);
  return entries && entries.every((entry): entry is string => text(entry, 160, true)) ? entries : null;
}
function copyWardrobe(value: unknown): WardrobeItem[] | null {
  const entries = array(value, 1000);
  if (!entries) return null;
  const items: WardrobeItem[] = [];
  for (const entry of entries) {
    const r = record(entry, ["id", "name", "category", "color", "warmth", "styles", "occasions", "available"]);
    if (!r || !text(r.id, 128) || r.id.trim() !== r.id || !text(r.name, 160) || !text(r.color, 160)
      || !CATEGORIES.some((category) => r.category === category)
      || (r.warmth !== 0 && r.warmth !== 1 && r.warmth !== 2 && r.warmth !== 3)
      || typeof r.available !== "boolean") return null;
    const styles = strings(r.styles), occasions = strings(r.occasions);
    if (!styles || !occasions) return null;
    items.push({ id: r.id, name: r.name, category: r.category as Category, color: r.color,
      warmth: r.warmth, styles, occasions, available: r.available });
  }
  return items;
}
function copyProfile(value: unknown): StyleProfile | null {
  const r = record(value, ["preferredColors", "preferredStyles", "avoidColors", "traditions", "favoriteCreators", "budgetCad"]);
  if (!r || typeof r.budgetCad !== "number" || !Number.isFinite(r.budgetCad) || r.budgetCad < 0) return null;
  const preferredColors = strings(r.preferredColors), preferredStyles = strings(r.preferredStyles);
  const avoidColors = strings(r.avoidColors), traditions = strings(r.traditions), favoriteCreators = strings(r.favoriteCreators);
  return preferredColors && preferredStyles && avoidColors && traditions && favoriteCreators
    ? { preferredColors, preferredStyles, avoidColors, traditions, favoriteCreators, budgetCad: r.budgetCad } : null;
}
function copyContext(value: unknown): OutfitContext | null {
  const r = record(value, ["occasion", "activity", "temperatureC", "precipitation", "dressCode"]);
  if (!r || !text(r.occasion, 160, true) || !text(r.activity, 160, true) || !text(r.dressCode, 160, true)
    || typeof r.temperatureC !== "number" || !Number.isFinite(r.temperatureC)
    || (r.precipitation !== "none" && r.precipitation !== "rain" && r.precipitation !== "snow")) return null;
  return { occasion: r.occasion, activity: r.activity, dressCode: r.dressCode, temperatureC: r.temperatureC, precipitation: r.precipitation };
}
interface Snapshot {
  generation: number;
  allowModelRanking: boolean;
  wardrobe: WardrobeItem[];
  profile: StyleProfile;
  context: OutfitContext;
}
function snapshot(value: unknown): Snapshot | null {
  try {
    const r = record(value, ["generation", "allowModelRanking", "wardrobe", "profile", "context"]);
    if (!r || typeof r.generation !== "number" || !Number.isSafeInteger(r.generation) || r.generation < 0
      || typeof r.allowModelRanking !== "boolean") return null;
    const wardrobe = copyWardrobe(r.wardrobe), profile = copyProfile(r.profile), context = copyContext(r.context);
    return wardrobe && profile && context
      ? { generation: r.generation, allowModelRanking: r.allowModelRanking, wardrobe, profile, context } : null;
  } catch { return null; } // Untrusted exotic objects/proxies are not valid snapshots.
}

const normalize = (s: string) => s.trim().toLowerCase();
function candidates(state: Snapshot, looks: readonly Outfit[]): StyleRankingCandidate[] {
  const byId = new Map(state.wardrobe.map((item) => [item.id, item]));
  const colors = new Set(state.profile.preferredColors.map(normalize));
  const styles = new Set(state.profile.preferredStyles.map(normalize));
  return looks.map((look, index) => {
    const items = look.itemIds.map((id) => byId.get(id));
    return {
      candidateId: `g${state.generation}-look-${index + 1}`,
      matchedColors: COLORS.filter((color) => colors.has(color) && items.some((item) => item && normalize(item.color) === color)),
      matchedStyles: STYLES.filter((style) => styles.has(style) && items.some((item) => item && item.styles.some((tag) => normalize(tag) === style))),
    };
  });
}
function parseResponse(value: unknown, slots: readonly string[]): string[] | null {
  try {
    const r = record(value, ["candidateIds"]);
    const entries = r && array(r.candidateIds, slots.length);
    if (!entries || !entries.length || !entries.every((entry): entry is string => typeof entry === "string" && slots.includes(entry))
      || new Set(entries).size !== entries.length) return null;
    return entries;
  } catch { return null; }
}

/**
 * Provider-agnostic, local boundary. The existing engine is sole authority of
 * candidate validity and explanations. A hypothetical model can only select and
 * reorder bounded ephemeral slots using selected fixed-vocabulary style/color matches.
 * Exact current snapshot is compared locally (no hashes or data sent externally).
 * Never makes requests, attaches user identifiers, or generates advice.
 */
export function prepareStyleRanking(input: StyleRankingInput): PreparedStyleRanking {
  const initial = snapshot(input);
  const fallback = initial ? recommendOutfits(initial.wardrobe, initial.profile, initial.context) : [];
  const proposed = initial?.allowModelRanking ? candidates(initial, fallback) : [];
  // No reason to expose any data if there is nothing for the model to distinguish.
  const distinguishable = new Set(proposed.map((slot) => JSON.stringify([slot.matchedColors, slot.matchedStyles]))).size > 1;
  const slots = distinguishable ? proposed : [];
  const validSlots = slots.map((slot) => slot.candidateId);
  // Exact local snapshot equality; input changes even when ranking IDs stay the same invalidate the response.
  // The closure contains personal metadata and must remain local, never serialized to a provider.
  const fence = initial ? JSON.stringify(initial) : null;
  return {
    offlineLooks: fallback,
    request: slots.length ? { candidates: slots } : null,
    resolve(current, response): StyleRankingResult {
      const fresh = snapshot(current);
      const looks = fresh ? recommendOutfits(fresh.wardrobe, fresh.profile, fresh.context) : [];
      if (!fresh) return { source: "deterministic", reason: "invalid_input", looks };
      if (!fresh.allowModelRanking || !initial?.allowModelRanking)
        return { source: "deterministic", reason: "disabled", looks };
      if (fence !== JSON.stringify(fresh))
        return { source: "deterministic", reason: "stale", looks };
      if (!looks.length) return { source: "deterministic", reason: "no_candidates", looks };
      if (!validSlots.length) return { source: "deterministic", reason: "no_signal", looks };
      const selected = parseResponse(response, validSlots);
      if (!selected) return { source: "deterministic", reason: "invalid_response", looks };
      // Same snapshot, deterministic engine order; never trust model-provided item IDs, scores or prose.
      const bySlot = new Map(validSlots.map((slot, index) => [slot, looks[index]]));
      const ordered: Outfit[] = [];
      for (const slot of selected) {
        const look = bySlot.get(slot);
        if (!look) return { source: "deterministic", reason: "invalid_response", looks };
        ordered.push(look);
      }
      return { source: "validated_order", reason: "candidate_order_only", looks: ordered };
    },
  };
}
