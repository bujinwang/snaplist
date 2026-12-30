/** Local, explicit-value styling domain. No location, calendar or inferred identity. */
export type Category = "top" | "bottom" | "dress" | "outerwear" | "shoes" | "bag" | "accessory";

export interface WardrobeItem {
  id: string;
  name: string;
  category: Category;
  color: string;
  /** User-provided relative warmth, 0 = light, 3 = heavy; not a safety rating. */
  warmth: 0 | 1 | 2 | 3;
  /** Explicit user-confirmed tags; e.g. "waterproof", "tradition:...", "creator:...". */
  styles: string[];
  occasions: string[];
  available: boolean;
}

export interface StyleProfile {
  preferredColors: string[];
  preferredStyles: string[];
  avoidColors: string[];
  /** Optional, explicit user-selected preferences; no inferred culture or identity. */
  traditions: string[];
  favoriteCreators: string[];
  budgetCad: number;
}

export interface OutfitContext {
  occasion: string;
  activity: string;
  temperatureC: number;
  precipitation: "none" | "rain" | "snow";
  /** "any", "none", or blank = unrestricted; otherwise an explicit wardrobe tag. */
  dressCode: string;
}

export interface Outfit {
  id: string;
  itemIds: string[];
  reason: string;
  score: number;
}

export interface ShoppingGap {
  category: Category;
  reason: string;
  /** A share of the explicit budget cap, not a quoted product price. */
  budgetCad: number;
  compatibleItemIds: string[];
}
