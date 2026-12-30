import type { Category, Outfit, OutfitContext, ShoppingGap, StyleProfile, WardrobeItem } from "./types";

// The first local implementation deliberately uses inspectable rules rather than claiming
// live weather, calendar, image, culture, creator, shopping or safety knowledge.
const CATEGORIES: readonly Category[] = ["top", "bottom", "dress", "outerwear", "shoes", "bag", "accessory"];
const MAX_PER_CATEGORY = 8;
const MAX_OUTFITS = 3;
const MAX_GAP_COMPATIBLE_ITEMS = 8;
const NEUTRAL_COLORS = new Set(["black", "white", "gray", "grey", "navy", "beige", "cream", "brown", "ivory"]);
const ANY_VALUES = new Set(["", "any", "none", "no preference", "all"]);

const normalize = (value: string): string => value.trim().toLowerCase();
const lexicalCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
function isStrings(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  // every/map skip holes, but spreading a sparse tag array produces undefined.
  // Treat an absent slot (including inherited data) as malformed, not as a tag.
  for (let i = 0; i < value.length; i++) {
    if (!Object.prototype.hasOwnProperty.call(value, i) || typeof value[i] !== "string") return false;
  }
  return true;
}
const isNonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const isCategory = (value: unknown): value is Category =>
  typeof value === "string" && CATEGORIES.some((category) => category === value);
const asSet = (values: readonly string[]): Set<string> => new Set(values.map(normalize).filter(Boolean));
const hasAny = (tags: Set<string>, targets: readonly string[]): boolean => targets.some((value) => tags.has(value));
const intersections = (a: Set<string>, b: Set<string>): number => {
  let matches = 0;
  for (const value of a) if (b.has(value)) matches++;
  return matches;
};

interface Preferences {
  preferredColors: Set<string>;
  preferredStyles: Set<string>;
  avoidColors: Set<string>;
  traditionTags: Set<string>;
  creatorTags: Set<string>;
  budgetCad: number;
}
interface Context {
  occasion: string;
  activity: string;
  temp: number;
  precipitation: OutfitContext["precipitation"];
  dressCode: string;
  requiredOuterwear: boolean;
}
interface Candidate {
  item: WardrobeItem;
  tags: Set<string>;
  color: string;
  itemScore: number;
}
interface Prepared {
  preferences: Preferences;
  context: Context;
  byCategory: Record<Category, Candidate[]>;
}

function readPreferences(profile: StyleProfile): Preferences | null {
  if (!profile || !isStrings(profile.preferredColors) || !isStrings(profile.preferredStyles)
      || !isStrings(profile.avoidColors) || !isStrings(profile.traditions) || !isStrings(profile.favoriteCreators)) return null;
  const prefix = (values: readonly string[], type: string): Set<string> =>
    new Set([...asSet(values)].map((value) => `${type}:${value}`));
  return {
    preferredColors: asSet(profile.preferredColors),
    preferredStyles: asSet(profile.preferredStyles),
    avoidColors: asSet(profile.avoidColors),
    traditionTags: prefix(profile.traditions, "tradition"),
    creatorTags: prefix(profile.favoriteCreators, "creator"),
    budgetCad: typeof profile.budgetCad === "number" ? profile.budgetCad : 0,
  };
}

function readContext(context: OutfitContext): Context | null {
  if (!context || typeof context.occasion !== "string" || typeof context.activity !== "string"
      || typeof context.dressCode !== "string" || !Number.isFinite(context.temperatureC)
      || !["none", "rain", "snow"].includes(context.precipitation)) return null;
  // Extremes beyond the simple relative warmth model require actual protective specs.
  // Do not imply a generic wardrobe entry is safe in extreme conditions.
  if (context.temperatureC < -25 || context.temperatureC > 40) return null;
  return {
    occasion: normalize(context.occasion), activity: normalize(context.activity),
    temp: context.temperatureC, precipitation: context.precipitation, dressCode: normalize(context.dressCode),
    requiredOuterwear: context.temperatureC <= 10 || context.precipitation !== "none",
  };
}

/** Gate the wearable pieces conservatively from explicit wardrobe metadata. */
function qualifies(candidate: Candidate, preferences: Preferences, context: Context): boolean {
  const { item, color, tags } = candidate;
  if (preferences.avoidColors.has(color)) return false;
  if (!ANY_VALUES.has(context.dressCode) && !hasAny(tags, [context.dressCode, "any", "all"])) return false;
  const category = item.category;
  const isBase = category === "top" || category === "bottom" || category === "dress";
  if (isBase) {
    if (context.temp <= 0 && item.warmth < 2) return false;
    if (context.temp >= 25 && item.warmth > 1) return false;
  }
  if (category === "outerwear") {
    const warmthMinimum = context.temp <= 0 ? 3 : context.temp <= 10 ? 2 : 0;
    if (item.warmth < warmthMinimum || (context.temp >= 25 && item.warmth > 1)) return false;
  }
  if (category === "shoes") {
    if (context.temp <= 0 && item.warmth < 2) return false;
    if (context.temp >= 25 && item.warmth > 1) return false;
  }
  // A precipitation tag is user-confirmed suitability, never inferred from colors/names.
  if ((category === "outerwear" || category === "shoes") && context.precipitation !== "none") {
    const wetTags = context.precipitation === "snow" ? ["waterproof", "snow-ready"] : ["waterproof", "rain-ready"];
    if (!hasAny(tags, wetTags)) return false;
  }
  return true;
}

function scoreItem(candidate: Candidate, preferences: Preferences, context: Context): number {
  let score = 0;
  const { item, color, tags } = candidate;
  if (preferences.preferredColors.has(color)) score += 4;
  score += intersections(tags, preferences.preferredStyles) * 3;
  score += (intersections(tags, preferences.traditionTags) + intersections(tags, preferences.creatorTags)) * 4;
  if (!ANY_VALUES.has(context.occasion) && tags.has(context.occasion)) score += 5;
  if (!ANY_VALUES.has(context.activity) && tags.has(context.activity)) score += 5;
  if (!ANY_VALUES.has(context.dressCode) && tags.has(context.dressCode)) score += 2;
  // Prefer lighter items in hot contexts, more warmth in cold contexts without assuming actual insulation.
  if (item.category !== "bag" && item.category !== "accessory") {
    const desiredWarmth = context.temp <= 0 ? (item.category === "outerwear" ? 3 : 2)
      : context.temp <= 10 ? (item.category === "outerwear" ? 2 : 1)
        : context.temp >= 25 ? 0 : 1;
    score += 2 - Math.abs(desiredWarmth - item.warmth);
  }
  return score;
}

function prepare(wardrobe: readonly WardrobeItem[], profile: StyleProfile, context: OutfitContext): Prepared | null {
  const preferences = readPreferences(profile);
  const normalizedContext = readContext(context);
  if (!preferences || !normalizedContext || !Array.isArray(wardrobe)) return null;
  const items: readonly WardrobeItem[] = wardrobe;
  const byCategory: Record<Category, Candidate[]> = {
    top: [], bottom: [], dress: [], outerwear: [], shoes: [], bag: [], accessory: [],
  };
  // A reused ID is ambiguous ownership/metadata. Discard ALL versions, not just whichever
  // happens to be visited first, so reorderings cannot turn an unavailable item into a suggestion.
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item && isNonempty(item.id)) counts.set(item.id, (counts.get(item.id) ?? 0) + 1);
  }
  for (const item of items) {
    if (!item || !isNonempty(item.id) || item.id !== item.id.trim() || counts.get(item.id) !== 1 || item.available !== true
        || !isNonempty(item.name) || !isNonempty(item.color) || !isCategory(item.category)
        || ![0, 1, 2, 3].includes(item.warmth) || !isStrings(item.styles) || !isStrings(item.occasions)) continue;
    const candidate: Candidate = { item, color: normalize(item.color), tags: asSet([...item.styles, ...item.occasions]), itemScore: 0 };
    if (!qualifies(candidate, preferences, normalizedContext)) continue;
    candidate.itemScore = scoreItem(candidate, preferences, normalizedContext);
    byCategory[item.category].push(candidate);
  }
  for (const category of CATEGORIES) {
    byCategory[category] = byCategory[category]
      .sort((a, b) => b.itemScore - a.itemScore || lexicalCompare(a.item.id, b.item.id))
      .slice(0, MAX_PER_CATEGORY);
  }
  return { preferences, context: normalizedContext, byCategory };
}

/** A conservative, explainable color pairing heuristic; it is not a trained personal stylist. */
function paletteScore(items: readonly Candidate[]): number {
  const colors = new Set(items.map((entry) => entry.color));
  const nonNeutralCount = [...colors].filter((color) => !NEUTRAL_COLORS.has(color)).length;
  return Math.max(-4, 3 - nonNeutralCount * 2);
}

function addOptional(items: Candidate[], options: readonly Candidate[]): Candidate[] {
  // A bag/accessory is additive only when explicitly available and allowed. Prefer the
  // option that doesn't lower the simple palette score; one of each slot maximum.
  const basePalette = paletteScore(items);
  const chosen = options.map((option) => ({ option, score: option.itemScore + paletteScore([...items, option]) - basePalette }))
    .filter(({ score }) => score >= 0)
    .sort((a, b) => b.score - a.score || lexicalCompare(a.option.item.id, b.option.item.id))[0];
  return chosen ? [...items, chosen.option] : items;
}

function outfitReason(items: readonly Candidate[], preferences: Preferences, context: Context): string {
  const outfitTags = new Set(items.flatMap((candidate) => [...candidate.tags]));
  const reasons = ["Available, owned wardrobe items only"];
  if (context.requiredOuterwear) reasons.push("includes a layer based on entered weather");
  if (context.precipitation !== "none") reasons.push("outerwear and shoes have explicit precipitation tags");
  if (!ANY_VALUES.has(context.dressCode)) reasons.push("explicit dress-code tags match");
  for (const [label, value] of [["occasion", context.occasion], ["activity", context.activity]] as const) {
    if (!ANY_VALUES.has(value)) reasons.push(outfitTags.has(value)
      ? `explicit ${label} tag matches` : `no matching ${label} tag; verify suitability`);
  }
  if (items.some(({ color }) => preferences.preferredColors.has(color))) reasons.push("includes preferred colors");
  if (intersections(outfitTags, preferences.preferredStyles) > 0) reasons.push("includes preferred style tags");
  if (preferences.traditionTags.size > 0) reasons.push(intersections(outfitTags, preferences.traditionTags) > 0
    ? "matches explicitly selected tradition tags" : "selected tradition not represented by item tags");
  if (preferences.creatorTags.size > 0) reasons.push(intersections(outfitTags, preferences.creatorTags) > 0
    ? "matches explicitly selected creator tags (style inspiration only)" : "selected creator not represented by item tags");
  reasons.push("warmth and styling are metadata heuristics; verify comfort and suitability");
  return `${reasons.join("; ")}.`;
}

/** Return at most three complete owned outfits, or an empty result if the hard rules cannot be met. */
export function recommendOutfits(wardrobe: readonly WardrobeItem[], profile: StyleProfile, context: OutfitContext): Outfit[] {
  const prepared = prepare(wardrobe, profile, context);
  if (!prepared) return [];
  const { preferences, context: normalizedContext, byCategory } = prepared;
  if (byCategory.shoes.length === 0 || (normalizedContext.requiredOuterwear && byCategory.outerwear.length === 0)) return [];
  const bases = [
    ...byCategory.top.flatMap((top) => byCategory.bottom.map((bottom) => [top, bottom])),
    ...byCategory.dress.map((dress) => [dress]),
  ];
  const outerwear: (Candidate | null)[] = normalizedContext.requiredOuterwear ? byCategory.outerwear
    : normalizedContext.temp < 18 ? [null, ...byCategory.outerwear] : [null];
  const ranked: Outfit[] = [];
  for (const base of bases) {
    for (const shoes of byCategory.shoes) {
      for (const outer of outerwear) {
        const required = [...base, ...(outer ? [outer] : []), shoes];
        const withBag = addOptional(required, byCategory.bag);
        const selected = addOptional(withBag, byCategory.accessory);
        const itemIds = selected.map(({ item }) => item.id);
        // JSON canonical array identity is unambiguous even if an input ID contains delimiters.
        const id = JSON.stringify(itemIds);
        const score = selected.reduce((sum, candidate) => sum + candidate.itemScore, 0) + paletteScore(selected);
        ranked.push({ id, itemIds, score, reason: outfitReason(selected, preferences, normalizedContext) });
        ranked.sort((a, b) => b.score - a.score || lexicalCompare(a.id, b.id));
        if (ranked.length > MAX_OUTFITS) ranked.pop();
      }
    }
  }
  return ranked;
}

/** Use the numeric input's decimal spelling, not binary multiplication rounded down by accident. */
function budgetLimitCents(value: number): number | null {
  if (!Number.isFinite(value) || value < 0.01) return null;
  const match = /^(\d+)(?:\.(\d+))?$/.exec(String(value));
  if (!match || match[1] === undefined) return null;
  const whole = Number(match[1]);
  // A fractional cent is not spendable; truncate rather than round the budget upwards.
  const fraction = Number((match[2] ?? "").padEnd(2, "0").slice(0, 2));
  const cents = whole * 100 + fraction;
  return Number.isSafeInteger(whole) && Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

/** Rank core base clothing first, then shoes/layers, then optional extras. */
function compatibilityPriority(category: Category): number {
  if (category === "top" || category === "bottom" || category === "dress") return 0;
  if (category === "outerwear" || category === "shoes") return 1;
  return 2;
}

/**
 * Allocate only whole cents. The public local contract uses CAD numbers, so even
 * an IEEE-754 addition (e.g. 0.10 + 0.10 + 0.10) must not report a number over
 * the supplied cap. Conservatively leave an extra cent unallocated if needed.
 */
function allocateBudget(value: number, count: number): number[] | null {
  const limit = budgetLimitCents(value);
  if (limit === null || count < 1) return null;
  const each = Math.floor(limit / count);
  if (each < 1 || each * count > limit) return null;
  const cents = Array<number>(count).fill(each);
  const displaySum = () => cents.reduce((sum, amount) => sum + amount / 100, 0);
  // Bounded rounding guard: if even conservative cent amounts can't satisfy both
  // representations, abstain instead of silently exceeding the explicit budget.
  for (let attempts = 0; attempts < 4 && displaySum() > value; attempts++) {
    const last = cents[count - 1];
    if (last === undefined || last <= 1) return null;
    cents[count - 1] = last - 1;
  }
  if (displaySum() > value) return null;
  return cents.map((amount) => amount / 100);
}

/**
 * A shopping gap is a missing required slot in the entered context, not a retailer
 * recommendation, a product search, an actual price or permission to buy. An absent optional
 * accessory isn't automatically a reason to buy one. Budget shares never exceed the cap.
 */
export function recommendShoppingGaps(wardrobe: readonly WardrobeItem[], profile: StyleProfile, context: OutfitContext): ShoppingGap[] {
  const prepared = prepare(wardrobe, profile, context);
  if (!prepared) return [];
  const { preferences, context: normalizedContext, byCategory } = prepared;
  if (!Number.isFinite(preferences.budgetCad) || preferences.budgetCad <= 0) return [];
  const qualifying = CATEGORIES.flatMap((category) => byCategory[category]);
  // With zero context-qualified existing items we have no trustworthy wardrobe pairing
  // evidence. Encourage entering owned items rather than recommending an entire new wardrobe.
  if (!qualifying.some(({ item }) => item.category !== "bag" && item.category !== "accessory")) return [];
  const missing: Category[] = [];
  if (byCategory.dress.length === 0) {
    if (byCategory.top.length === 0) missing.push("top");
    if (byCategory.bottom.length === 0) missing.push("bottom");
  }
  if (normalizedContext.requiredOuterwear && byCategory.outerwear.length === 0) missing.push("outerwear");
  if (byCategory.shoes.length === 0) missing.push("shoes");
  if (missing.length === 0) return [];
  const allocations = allocateBudget(preferences.budgetCad, missing.length);
  if (!allocations) return [];
  const compatibleItemIds = qualifying.sort((a, b) =>
    compatibilityPriority(a.item.category) - compatibilityPriority(b.item.category)
    || b.itemScore - a.itemScore || lexicalCompare(a.item.id, b.item.id))
    .slice(0, MAX_GAP_COMPATIBLE_ITEMS).map(({ item }) => item.id);
  const gaps: ShoppingGap[] = [];
  for (const [index, category] of missing.entries()) {
    const budgetCad = allocations[index];
    if (budgetCad === undefined) return [];
    gaps.push({
      category,
      reason: `No available ${category} with recorded metadata meeting the entered weather and dress-code rules. Check unrecorded or unavailable items first. Listed wardrobe candidates meet entered rules; verify actual pairing. This is a potential category gap, not a product or price recommendation.`,
      budgetCad,
      compatibleItemIds: [...compatibleItemIds],
    });
  }
  return gaps;
}
