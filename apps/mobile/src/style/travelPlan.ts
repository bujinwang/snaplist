import { recommendOutfits } from "./engine";
import type { Category, Outfit, OutfitContext, StyleProfile, WardrobeItem } from "./types";

/** Explicit local calendar date and entered conditions; there is no calendar or forecast access. */
export interface TravelEvent {
  id: string;
  day: string;
  context: OutfitContext;
}
export interface TravelPlanOptions {
  /** False means no garment is chosen for more than one event, including shoes and extras.
   * True permits reuse; it does not assume laundering or guarantee hygiene. */
  allowRewear: boolean;
}
export interface TravelEventLook {
  eventId: string;
  day: string;
  outfit: Outfit | null;
  reason: string;
}
export interface TravelPackingItem {
  itemId: string;
  category: Category;
}
export type TravelPlanResult =
  | { ok: true; events: TravelEventLook[]; packing: TravelPackingItem[] }
  | { ok: false; reason: string };

const MAX_EVENTS = 31;
const MAX_WARDROBE = 5000;
const BEAM_WIDTH = 12;
const compareText = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

function validDay(day: unknown): day is string {
  if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day.length !== 10) return false;
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(5, 7));
  const date = Number(day.slice(8, 10));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return year >= 1 && month >= 1 && month <= 12 && date >= 1 && date <= (days[month - 1] ?? 0);
}
function validId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id === id.trim();
}
function supportedContext(context: OutfitContext): boolean {
  return !!context && typeof context.occasion === "string" && typeof context.activity === "string"
    && typeof context.dressCode === "string" && Number.isFinite(context.temperatureC)
    && context.temperatureC >= -25 && context.temperatureC <= 40
    && ["none", "rain", "snow"].includes(context.precipitation);
}
interface PartialPlan {
  looks: TravelEventLook[];
  ids: ReadonlySet<string>;
  matched: number;
  score: number;
  signature: string;
}
function comparePlans(a: PartialPlan, b: PartialPlan): number {
  return b.matched - a.matched || a.ids.size - b.ids.size || b.score - a.score || compareText(a.signature, b.signature);
}
function extend(plan: PartialPlan, event: TravelEvent, outfit: Outfit | null, reason: string): PartialPlan {
  const looks = [...plan.looks, { eventId: event.id, day: event.day, outfit, reason }];
  return {
    looks, ids: new Set([...plan.ids, ...(outfit?.itemIds ?? [])]),
    matched: plan.matched + (outfit ? 1 : 0), score: plan.score + (outfit?.score ?? 0),
    signature: JSON.stringify(looks.map((look) => look.outfit?.id ?? null)),
  };
}

/**
 * Bounded, deterministic beam search over the existing engine's candidate outfits.
 * Prefer more covered events, then fewer unique packed items, then style score.
 * This is a heuristic capsule suggestion, not a guarantee of a globally smallest
 * bag or complete coverage. No actual itinerary, forecast, laundering or booking.
 * A single current wardrobe snapshot controls availability across entered events.
 */
export function planTravelOutfits(
  wardrobe: readonly WardrobeItem[], profile: StyleProfile, events: readonly TravelEvent[], options: TravelPlanOptions,
): TravelPlanResult {
  if (!Array.isArray(wardrobe) || wardrobe.length > MAX_WARDROBE)
    return { ok: false, reason: "Supply a wardrobe snapshot of at most 5000 items." };
  if (!Array.isArray(events) || events.length === 0 || events.length > MAX_EVENTS)
    return { ok: false, reason: "Supply 1 to 31 events." };
  if (!options || typeof options.allowRewear !== "boolean")
    return { ok: false, reason: "Explicitly choose whether to allow garment reuse." };
  const eventIds = new Set<string>();
  const sorted: TravelEvent[] = [];
  for (const event of events) {
    if (!event || !validId(event.id) || !validDay(event.day) || eventIds.has(event.id))
      return { ok: false, reason: "Events require distinct IDs and valid local Gregorian dates." };
    eventIds.add(event.id);
    sorted.push(event);
  }
  sorted.sort((a, b) => compareText(a.day, b.day) || compareText(a.id, b.id));
  let beam: PartialPlan[] = [{ looks: [], ids: new Set(), matched: 0, score: 0, signature: "" }];

  for (const event of sorted) {
    const supported = supportedContext(event.context);
    const original = supported ? recommendOutfits(wardrobe, profile, event.context) : [];
    const next: PartialPlan[] = [];
    for (const plan of beam) {
      const candidates = !options.allowRewear && plan.ids.size && original.length
        ? recommendOutfits(wardrobe.filter((item) => !item || !plan.ids.has(item.id)), profile, event.context)
        : original;
      for (const outfit of candidates) {
        next.push(extend(plan, event, outfit, outfit.reason));
      }
      if (!candidates.length || !options.allowRewear) {
        const reason = !supported
          ? "Unsupported or missing entered conditions; no outfit suggested."
          : !original.length ? "No complete matching outfit from available owned items under entered conditions and preferences."
            : "No look selected for this event within the no-rewear capsule; the bounded search may not find every alternative.";
        next.push(extend(plan, event, null, reason));
      }
    }
    // Identical packed sets have equivalent future availability and packing cost,
    // so only retain the best prefix for each set before pruning the search.
    next.sort(comparePlans);
    const seen = new Set<string>();
    beam = [];
    for (const candidate of next) {
      const key = JSON.stringify([...candidate.ids].sort(compareText));
      if (seen.has(key)) continue;
      seen.add(key);
      beam.push(candidate);
      if (beam.length === BEAM_WIDTH) break;
    }
  }

  const best = beam[0];
  if (!best) return { ok: false, reason: "No plan could be constructed." };
  // Only IDs already selected by the owned-outfit engine are included; the engine
  // discards ambiguous duplicate IDs and unavailable or invalid wardrobe items.
  const packing: TravelPackingItem[] = wardrobe
    .filter((item) => !!item && best.ids.has(item.id))
    .map((item) => ({ itemId: item.id, category: item.category }))
    .sort((a, b) => compareText(a.category, b.category) || compareText(a.itemId, b.itemId));
  return { ok: true, events: best.looks, packing };
}
