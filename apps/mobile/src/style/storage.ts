/**
 * Local, mock-only wardrobe snapshots. No provider, network, analytics or ambient identity.
 *
 * The caller supplies the current session from its live identity boundary, including an epoch
 * which MUST change on each identity/readiness transition (even A -> B -> A). Do not capture
 * stale render props in that callback. A storage instance is not an authentication mechanism:
 * the caller must only expose it inside the unconfigured mock surface. Use a single stable
 * backing store object so all adapter instances share one per-owner in-process queue.
 * A caller must also fence the resolved result against its current identity before rendering;
 * a local I/O operation already resolved cannot revoke a subsequent consumer action.
 *
 * This adapter stores only an explicitly selected subset of the style profile. Traditions,
 * favorite creators, explicit preference tags (tradition:/creator:/culture:/religion:),
 * calendar/weather/event/location context and photos are not persisted.
 * Free-text fields can still contain personal information; caller must obtain any appropriate
 * consent before real use. The supplied device key-value store is not an encrypted vault.
 */
import type { StyleProfile, WardrobeItem } from "./types";

export interface LocalStyleKeyValueStore {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export interface LocalStyleSession {
  ready: boolean;
  mode: "mock" | "live";
  subject: string;
  isAnon: boolean;
  /** Opaque transition identifier. Change on every owner/mode/readiness transition. */
  epoch: string;
}

export type LocalStyleProfile = Pick<StyleProfile,
  "preferredColors" | "preferredStyles" | "avoidColors" | "budgetCad">;
export interface LocalStyleSnapshot {
  wardrobe: WardrobeItem[];
  profile: LocalStyleProfile;
}
export type LocalStyleFailure = { status: "blocked" | "invalid" | "corrupt" | "owner_mismatch" | "storage_error" };
export type LocalStyleLoadResult = { status: "loaded"; snapshot: LocalStyleSnapshot } | { status: "empty" } | LocalStyleFailure;
export type LocalStyleSaveResult = { status: "saved" } | LocalStyleFailure;
export type LocalStyleClearResult = { status: "cleared" } | LocalStyleFailure;

export interface LocalStyleStorage {
  load(owner: string): Promise<LocalStyleLoadResult>;
  save(owner: string, snapshot: LocalStyleSnapshot): Promise<LocalStyleSaveResult>;
  /** Explicit recovery: clears an absent or corrupted snapshot at the captured owner's key.
   * A decodable envelope claiming another owner is never cleared, even on this path. */
  clear(owner: string): Promise<LocalStyleClearResult>;
}

const KEY_PREFIX = "snaplist.local-style.v1.";
const OWNER = /^anon_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const CATEGORIES = ["top", "bottom", "dress", "outerwear", "shoes", "bag", "accessory"] as const;
const MAX_WARDROBE = 1000;
const MAX_DOCUMENT = 3_000_000;
const MAX_TAGS = 32;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const SESSION_ONLY_TAG = /^(?:tradition|creator|culture|religion)\s*:/i;

function isOwner(value: unknown): value is string {
  return typeof value === "string" && OWNER.test(value);
}

function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max &&
    value.trim() === value && !CONTROL.test(value);
}

/** Only own data properties of plain records are accepted, with no extras. */
function record(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length || !fields.every((key) => keys.includes(key))) return false;
  return fields.every((key) => {
    const d = Object.getOwnPropertyDescriptor(value, key);
    return d !== undefined && "value" in d && d.enumerable;
  });
}

/** Reject sparse arrays, getters, symbols, and custom properties rather than silently dropping them. */
function dense(value: unknown, max: number): value is unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > max) return false;
  if (Reflect.ownKeys(value).length !== value.length + 1) return false;
  for (let i = 0; i < value.length; i++) {
    const d = Object.getOwnPropertyDescriptor(value, String(i));
    if (d === undefined || !("value" in d) || !d.enumerable) return false;
  }
  return true;
}

function tags(value: unknown, maxLength = 64): string[] | null {
  if (!dense(value, MAX_TAGS) || !value.every((x) => text(x, maxLength) && !SESSION_ONLY_TAG.test(x))) return null;
  const out = value.slice() as string[];
  return new Set(out).size === out.length ? out : null;
}

function item(value: unknown): WardrobeItem | null {
  if (!record(value, ["id", "name", "category", "color", "warmth", "styles", "occasions", "available"])) return null;
  const { id, name, category, color, warmth, available } = value;
  if (!text(id, 128) || !text(name, 120) || !text(color, 64) ||
      typeof category !== "string" || !(CATEGORIES as readonly string[]).includes(category) ||
      (warmth !== 0 && warmth !== 1 && warmth !== 2 && warmth !== 3) || Object.is(warmth, -0) || typeof available !== "boolean") return null;
  const styles = tags(value.styles);
  const occasions = tags(value.occasions);
  if (!styles || !occasions) return null;
  return { id, name, category: category as WardrobeItem["category"], color, warmth, styles, occasions, available };
}

function profile(value: unknown): LocalStyleProfile | null {
  if (!record(value, ["preferredColors", "preferredStyles", "avoidColors", "budgetCad"])) return null;
  const preferredColors = tags(value.preferredColors);
  const preferredStyles = tags(value.preferredStyles);
  const avoidColors = tags(value.avoidColors);
  const budgetCad = value.budgetCad;
  if (!preferredColors || !preferredStyles || !avoidColors || typeof budgetCad !== "number" ||
      !Number.isFinite(budgetCad) || budgetCad < 0 || budgetCad > 1_000_000 || Object.is(budgetCad, -0)) return null;
  return { preferredColors, preferredStyles, avoidColors, budgetCad };
}

/** Validate and make a fresh value before queuing any asynchronous work. */
function snapshot(value: unknown): LocalStyleSnapshot | null {
  if (!record(value, ["wardrobe", "profile"]) || !dense(value.wardrobe, MAX_WARDROBE)) return null;
  const p = profile(value.profile);
  if (!p) return null;
  const wardrobe: WardrobeItem[] = [];
  const seen = new Set<string>();
  for (const raw of value.wardrobe) {
    const row = item(raw);
    if (!row || seen.has(row.id)) return null;
    seen.add(row.id);
    wardrobe.push(row);
  }
  return { wardrobe, profile: p };
}

function encode(owner: string, data: LocalStyleSnapshot): string {
  return JSON.stringify({ version: 1, owner, wardrobe: data.wardrobe, profile: data.profile });
}

function decode(raw: unknown, owner: string): LocalStyleLoadResult {
  if (raw === null) return { status: "empty" };
  if (typeof raw !== "string" || raw.length > MAX_DOCUMENT) return { status: "corrupt" };
  try {
    const parsed: unknown = JSON.parse(raw);
    // Refuse another owner's claimed payload even if the rest of its shape is malformed.
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) &&
        Object.prototype.hasOwnProperty.call(parsed, "owner") &&
        (parsed as { owner: unknown }).owner !== owner) return { status: "owner_mismatch" };
    if (!record(parsed, ["version", "owner", "wardrobe", "profile"]) ||
        parsed.version !== 1 || parsed.owner !== owner) return { status: "corrupt" };
    const data = snapshot({ wardrobe: parsed.wardrobe, profile: parsed.profile });
    // Our writer always emits canonical compact JSON. A byte-for-byte round-trip rejects
    // duplicate names, escaped duplicates, extra whitespace and normalized malformed values.
    if (!data || raw !== encode(owner, data)) return { status: "corrupt" };
    return { status: "loaded", snapshot: data };
  } catch {
    return { status: "corrupt" };
  }
}

type SessionReader = () => LocalStyleSession;
function epochFor(getSession: SessionReader, owner: unknown): string | null {
  if (!isOwner(owner)) return null;
  try {
    const current = getSession();
    if (current.ready !== true || current.mode !== "mock" || current.isAnon !== true ||
        current.subject !== owner || !text(current.epoch, 128)) return null;
    return current.epoch;
  } catch {
    return null;
  }
}

// Serialize every load/save/clear for this backing-object/key, including across wrappers.
// This is a single-process guard, not a multi-process lock or a transactional guarantee.
const storeQueues = new WeakMap<LocalStyleKeyValueStore, Map<string, Promise<void>>>();
function enqueue<T>(store: LocalStyleKeyValueStore, key: string, action: () => Promise<T>): Promise<T> {
  let queues = storeQueues.get(store);
  if (!queues) {
    queues = new Map();
    storeQueues.set(store, queues);
  }
  const map = queues;
  const next = (map.get(key) ?? Promise.resolve()).then(action);
  const tail = next.then(() => undefined, () => undefined);
  map.set(key, tail);
  void tail.then(() => { if (map.get(key) === tail) map.delete(key); });
  return next;
}

export function createLocalStyleStorage(store: LocalStyleKeyValueStore, getSession: SessionReader): LocalStyleStorage {
  function current(owner: string, epoch: string): boolean {
    return epochFor(getSession, owner) === epoch;
  }
  async function read(owner: string, key: string, epoch: string): Promise<LocalStyleLoadResult> {
    if (!current(owner, epoch)) return { status: "blocked" };
    try {
      const raw = await store.getItem(key);
      if (!current(owner, epoch)) return { status: "blocked" };
      return decode(raw, owner);
    } catch {
      return { status: current(owner, epoch) ? "storage_error" : "blocked" };
    }
  }
  return {
    load(owner) {
      const epoch = epochFor(getSession, owner);
      if (epoch === null) return Promise.resolve({ status: "blocked" });
      const key = KEY_PREFIX + owner;
      return enqueue(store, key, () => read(owner, key, epoch));
    },
    save(owner, value) {
      const epoch = epochFor(getSession, owner);
      if (epoch === null) return Promise.resolve({ status: "blocked" });
      let raw: string;
      try {
        const data = snapshot(value);
        if (!data) return Promise.resolve({ status: "invalid" });
        raw = encode(owner, data);
        if (raw.length > MAX_DOCUMENT) return Promise.resolve({ status: "invalid" });
      } catch {
        return Promise.resolve({ status: "invalid" });
      }
      const key = KEY_PREFIX + owner;
      return enqueue(store, key, async () => {
        const existing = await read(owner, key, epoch);
        if (existing.status !== "loaded" && existing.status !== "empty") return existing;
        if (!current(owner, epoch)) return { status: "blocked" };
        try {
          // The key is captured, not recomposed from any subsequently changed session.
          // Already-dispatched local storage I/O cannot be recalled on identity transition.
          await store.setItem(key, raw);
          return { status: current(owner, epoch) ? "saved" : "blocked" };
        } catch {
          return { status: current(owner, epoch) ? "storage_error" : "blocked" };
        }
      });
    },
    clear(owner) {
      const epoch = epochFor(getSession, owner);
      if (epoch === null) return Promise.resolve({ status: "blocked" });
      const key = KEY_PREFIX + owner;
      return enqueue(store, key, async () => {
        const existing = await read(owner, key, epoch);
        if (existing.status !== "loaded" && existing.status !== "empty" && existing.status !== "corrupt") return existing;
        if (!current(owner, epoch)) return { status: "blocked" };
        try {
          await store.removeItem(key);
          return { status: current(owner, epoch) ? "cleared" : "blocked" };
        } catch {
          return { status: current(owner, epoch) ? "storage_error" : "blocked" };
        }
      });
    },
  };
}
