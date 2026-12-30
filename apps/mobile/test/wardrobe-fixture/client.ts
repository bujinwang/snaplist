/** Test-only transport. Inject into the local synthetic harness, never production routes. */
import type { WardrobeItem } from "../../src/style/types";

export type FixtureItemInput = Omit<WardrobeItem, "id">;
export type FixtureItem = WardrobeItem & { revision: number };
export type FixtureProfileInput = {
  preferredColors: string[]; preferredStyles: string[]; avoidColors: string[]; budgetCad: number;
};
export type FixtureWardrobe = { wardrobeRevision: number; items: FixtureItem[] };
export type FixtureItemMutation = { wardrobeRevision: number; item: FixtureItem };
export type FixtureDeletion = { wardrobeRevision: number; deleted: { id: string; revision: number } };
export type FixtureProfile = { profileRevision: number; profile: FixtureProfileInput | null };
export type FixtureExport = FixtureWardrobe & FixtureProfile & {
  fixtureOnly: true; tombstones: { id: string; revision: number }[];
};
export type FixtureFailure = "stale" | "conflict" | "invalid" | "unavailable" | "not_found" | "reload_required";
export type FixtureResult<T> = { ok: true; value: T } | { ok: false; reason: FixtureFailure };
type SamplePreview = { id: string; revision: number; png: string };
export interface WardrobeFixtureClient {
  previewSample(id: string, revision: number): Promise<FixtureResult<SamplePreview>>;
  listWardrobe(): Promise<FixtureResult<FixtureWardrobe>>;
  getItem(id: string): Promise<FixtureResult<FixtureItem>>;
  createSampleTop(expectedWardrobeRevision: number): Promise<FixtureResult<FixtureItemMutation>>;
  createItem(item: FixtureItemInput, expectedWardrobeRevision: number): Promise<FixtureResult<FixtureItemMutation>>;
  updateItem(id: string, item: FixtureItemInput, expectedWardrobeRevision: number, expectedItemRevision: number): Promise<FixtureResult<FixtureItemMutation>>;
  deleteItem(id: string, expectedWardrobeRevision: number, expectedItemRevision: number): Promise<FixtureResult<FixtureDeletion>>;
  getProfile(): Promise<FixtureResult<FixtureProfile>>;
  setProfile(profile: FixtureProfileInput, expectedProfileRevision: number): Promise<FixtureResult<FixtureProfile>>;
  clearProfile(expectedProfileRevision: number): Promise<FixtureResult<FixtureProfile>>;
  exportWardrobe(): Promise<FixtureResult<FixtureExport>>;
}
export interface FixtureClientOptions {
  /** Explicit same-origin fixture relay URL, not API environment or discovered website. */
  origin: string;
  /** Public synthetic view instance fence, not a user identifier or capability. */
  epoch: string;
  getCurrentEpoch: () => string | null;
  fetchImpl: typeof fetch;
}
const PREFIX = "/__wardrobe_fixture";
const EPOCH_HEADER = "X-Fixture-View-Epoch";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CATEGORIES = new Set(["top", "bottom", "dress", "outerwear", "shoes", "bag", "accessory"]);
const ITEM_KEYS = ["name", "category", "color", "warmth", "styles", "occasions", "available"];
const PROFILE_KEYS = ["preferredColors", "preferredStyles", "avoidColors", "budgetCad"];
const fail = <T>(reason: FixtureFailure): FixtureResult<T> => ({ ok: false, reason });
const isId = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
const rev = (v: unknown, min = 0): v is number => Number.isSafeInteger(v) && (v as number) >= min;
const nextRev = (v: number, previous: number): boolean => previous < Number.MAX_SAFE_INTEGER && v === previous + 1;
const rec = (v: unknown, keys: readonly string[]): Record<string, unknown> | null => {
  if (!v || typeof v !== "object" || Array.isArray(v) || Object.getPrototypeOf(v) !== Object.prototype) return null;
  const r = v as Record<string, unknown>;
  return Reflect.ownKeys(r).length === keys.length && keys.every(k => {
    const d = Object.getOwnPropertyDescriptor(r, k);
    return !!d && "value" in d && d.enumerable;
  }) ? r : null;
};
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0
  && Array.from(v).length <= max && v === v.trim() && !/[\x00-\x1f\x7f-\x9f]/u.test(v)
  && !Array.from(v).some(ch => ch.length === 1 && ch.charCodeAt(0) >= 0xd800 && ch.charCodeAt(0) <= 0xdfff);
function tags(v: unknown): v is string[] {
  if (!Array.isArray(v) || v.length > 32 || Reflect.ownKeys(v).length !== v.length + 1) return false;
  const seen = new Set<string>();
  for (let i = 0; i < v.length; i++) {
    const d = Object.getOwnPropertyDescriptor(v, String(i));
    if (!d || !("value" in d) || !d.enumerable || !text(d.value, 64) || seen.has(d.value)
        || /^(tradition|creator|culture|religion)\s*:/iu.test(d.value)) return false;
    seen.add(d.value);
  }
  return true;
}
function itemPayload(v: unknown): v is FixtureItemInput {
  const r = rec(v, ITEM_KEYS);
  return !!r && text(r.name, 120) && text(r.color, 64)
    && typeof r.category === "string" && CATEGORIES.has(r.category)
    && [0, 1, 2, 3].includes(r.warmth as number) && typeof r.available === "boolean"
    && tags(r.styles) && tags(r.occasions);
}
function item(v: unknown): v is FixtureItem {
  const r = rec(v, [...ITEM_KEYS, "id", "revision"]);
  if (!r || !isId(r.id) || !rev(r.revision, 1)) return false;
  const { id, revision, ...payload } = r;
  return itemPayload(payload);
}
function profilePayload(v: unknown): v is FixtureProfileInput {
  const r = rec(v, PROFILE_KEYS);
  return !!r && tags(r.preferredColors) && tags(r.preferredStyles) && tags(r.avoidColors)
    && typeof r.budgetCad === "number" && Number.isFinite(r.budgetCad) && r.budgetCad >= 0
    && r.budgetCad <= 1_000_000 && Number(r.budgetCad.toFixed(2)) === r.budgetCad;
}
function profile(v: unknown): v is FixtureProfile {
  const r = rec(v, ["profileRevision", "profile"]);
  return !!r && rev(r.profileRevision) && (r.profile === null || profilePayload(r.profile));
}
function deleted(v: unknown): v is FixtureDeletion["deleted"] {
  const r = rec(v, ["id", "revision"]);
  return !!r && isId(r.id) && rev(r.revision, 2);
}
function uniqueRecords<T extends { id: string }>(v: unknown, predicate: (x: unknown) => x is T): v is T[] {
  if (!Array.isArray(v) || v.length > 5000 || Reflect.ownKeys(v).length !== v.length + 1) return false;
  const seen = new Set<string>();
  for (let i = 0; i < v.length; i++) {
    const d = Object.getOwnPropertyDescriptor(v, String(i));
    if (!d || !("value" in d) || !d.enumerable || !predicate(d.value) || seen.has(d.value.id)) return false;
    seen.add(d.value.id);
  }
  return true;
}
// The aggregate increments once for every item create/update/delete. Subtract
// instead of summing untrusted revisions (which could overflow a safe integer).
function remainingRevision(total: number, records: readonly { revision: number }[]): number {
  for (const r of records) {
    if (r.revision > total) return -1;
    total -= r.revision;
  }
  return total;
}
function wardrobe(v: unknown): v is FixtureWardrobe {
  const r = rec(v, ["wardrobeRevision", "items"]);
  return !!r && rev(r.wardrobeRevision) && uniqueRecords(r.items, item)
    && remainingRevision(r.wardrobeRevision, r.items) >= 0;
}
function exported(v: unknown): v is FixtureExport {
  const r = rec(v, ["fixtureOnly", "wardrobeRevision", "items", "tombstones", "profileRevision", "profile"]);
  return !!r && r.fixtureOnly === true && wardrobe({ wardrobeRevision: r.wardrobeRevision, items: r.items })
    && profile({ profileRevision: r.profileRevision, profile: r.profile }) && uniqueRecords(r.items, item)
    && uniqueRecords(r.tombstones, deleted) && r.items.length + r.tombstones.length <= 5000
    && r.tombstones.every(t => !(r.items as FixtureItem[]).some(i => t.id === i.id))
    && remainingRevision(remainingRevision(r.wardrobeRevision as number, r.items), r.tombstones) === 0;
}
function samePayload(actual: FixtureItem, wanted: FixtureItemInput): boolean {
  return ITEM_KEYS.every(k => JSON.stringify(actual[k as keyof FixtureItemInput]) === JSON.stringify(wanted[k as keyof FixtureItemInput]));
}
function sameProfile(actual: FixtureProfileInput | null, wanted: FixtureProfileInput): boolean {
  return actual !== null && PROFILE_KEYS.every(k => JSON.stringify(actual[k as keyof FixtureProfileInput]) === JSON.stringify(wanted[k as keyof FixtureProfileInput]));
}

export function createWardrobeFixtureClient(opts: FixtureClientOptions): WardrobeFixtureClient {
  const origin = opts.origin;
  // No hostname fallback, userinfo, paths, arbitrary URL or real fetch target.
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || new URL(origin).origin !== origin || !isId(opts.epoch))
    throw new Error("Explicit loopback fixture origin and view epoch required.");
  const active = () => opts.getCurrentEpoch() === opts.epoch;
  let queue = Promise.resolve();
  let wardrobeRevision = 0;
  let profileRevision = 0;
  const items = new Map<string, { revision: number; fingerprint: string }>();
  const needsReload = { wardrobe: false, profile: false };
  let knownProfile: FixtureProfile | null = null;
  let fullRevision: number | null = null;
  // A missing previously active ID in a newer complete list proves at least
  // one further change; only a delete receipt or complete export confirms its
  // exact final revision. Confirmed tombstones are immutable.
  const tombstones = new Map<string, { revision: number; confirmed: boolean }>();
  const fingerprint = (v: FixtureItem) => JSON.stringify([v.id, v.revision, ...ITEM_KEYS.map(k => v[k as keyof FixtureItemInput])]);
  const priorRevision = (id: string) => items.get(id)?.revision ?? 0;
  function acceptItem(v: FixtureItem): boolean {
    const prior = items.get(v.id);
    return !tombstones.has(v.id) && (!prior || v.revision > prior.revision
      || (v.revision === prior.revision && fingerprint(v) === prior.fingerprint));
  }
  function rememberItem(v: FixtureItem): void {
    items.set(v.id, { revision: v.revision, fingerprint: fingerprint(v) });
  }
  function acceptProfile(v: FixtureProfile): boolean {
    return v.profileRevision >= profileRevision
      && (!knownProfile || v.profileRevision > knownProfile.profileRevision
        || JSON.stringify(v.profile) === JSON.stringify(knownProfile.profile));
  }
  function rememberProfile(v: FixtureProfile): void {
    profileRevision = v.profileRevision;
    knownProfile = JSON.parse(JSON.stringify({ profileRevision: v.profileRevision, profile: v.profile })) as FixtureProfile;
    needsReload.profile = false;
  }
  function acceptWardrobe(v: FixtureWardrobe): boolean {
    if (v.wardrobeRevision < wardrobeRevision || !v.items.every(acceptItem)) return false;
    if (v.wardrobeRevision === wardrobeRevision) {
      const present = new Set(v.items.map(i => i.id));
      const active = [...items.keys()].filter(id => !tombstones.has(id));
      if (active.some(id => !present.has(id))) return false;
      if (fullRevision === v.wardrobeRevision && active.length !== present.size) return false;
    }
    return true;
  }
  function rememberWardrobe(v: FixtureWardrobe): void {
    wardrobeRevision = v.wardrobeRevision;
    for (const i of v.items) rememberItem(i);
  }
  function rememberFullWardrobe(v: FixtureWardrobe): void {
    const present = new Set(v.items.map(i => i.id));
    for (const id of items.keys()) if (!present.has(id) && !tombstones.has(id)) {
      tombstones.set(id, { revision: priorRevision(id) + 1, confirmed: false });
    }
    rememberWardrobe(v);
    fullRevision = v.wardrobeRevision;
    needsReload.wardrobe = false;
  }
  function acceptTombstones(v: FixtureExport): boolean {
    const incoming = new Map(v.tombstones.map(t => [t.id, t.revision]));
    for (const [id, prior] of tombstones) {
      const revision = incoming.get(id);
      if (revision === undefined || revision < prior.revision || (prior.confirmed && revision !== prior.revision)) return false;
    }
    const active = new Set(v.items.map(i => i.id));
    for (const id of items.keys()) if (!active.has(id) && !incoming.has(id)) return false;
    return v.tombstones.every(t => t.revision > priorRevision(t.id));
  }
  function request<T>(method: string, path: string, body: unknown, successStatus: number,
    accept: (data: unknown) => data is T, remember?: (value: T) => void): Promise<FixtureResult<T>> {
    const write = method !== "GET";
    const lane = path === "/profile" ? "profile" : "wardrobe";
    const failure = (reason: FixtureFailure): FixtureResult<T> => {
      if (write && (reason === "reload_required" || reason === "conflict")) needsReload[lane] = true;
      return fail(reason);
    };
    // Snapshot explicit payload at invocation, before serialized request waits.
    let bodyText: string | undefined;
    try { if (body !== undefined) bodyText = JSON.stringify(body); }
    catch { return Promise.resolve(fail("invalid")); }
    const run = async (): Promise<FixtureResult<T>> => {
      try {
        if (!active()) return fail("stale");
        if (write && needsReload[lane]) return failure("reload_required");
        const response = await opts.fetchImpl(origin + PREFIX + path, {
          method, body: bodyText, headers: { [EPOCH_HEADER]: opts.epoch, ...(write ? { "Content-Type": "application/json" } : {}) },
          credentials: "omit", mode: "same-origin", redirect: "error", cache: "no-store",
        });
        if (!active()) return fail("stale");
        // Wrong/missing relay epoch while this view is still current leaves the
        // write outcome uncertain, so a further mutation needs a scoped reload.
        if (response.headers.get(EPOCH_HEADER) !== opts.epoch)
          return failure(write ? "reload_required" : "stale");
        if (response.redirected || (response.url && response.url !== origin + PREFIX + path)
            || response.headers.get("Content-Type") !== "application/json; charset=utf-8")
          return failure(write ? "reload_required" : "invalid");
        const data: unknown = await response.json();
        if (!active()) return fail("stale");
        if (response.status !== successStatus) {
          const err = rec(data, ["error"]);
          if (!err || typeof err.error !== "string") return failure(write ? "reload_required" : "invalid");
          if (response.status === 403) return fail("stale");
          if (response.status === 409) return failure("conflict");
          if (response.status === 404 && err.error === "not_found") return fail("not_found");
          if (response.status === 400 || response.status === 413 || response.status === 415) return fail("invalid");
          return failure(write ? "reload_required" : "unavailable");
        }
        if (!accept(data)) return failure(write ? "reload_required" : "invalid");
        remember?.(data);
        return { ok: true, value: data };
      } catch { return failure(!active() ? "stale" : write ? "reload_required" : "unavailable"); }
    };
    const result = queue.then(run);
    queue = result.then(() => undefined, () => undefined);
    return result;
  }
  const invalid = <T>(): Promise<FixtureResult<T>> => Promise.resolve(fail("invalid"));
  const conflict = <T>(): Promise<FixtureResult<T>> => Promise.resolve(fail("conflict"));
  function create(payload: FixtureItemInput, expected: number, sample: boolean): Promise<FixtureResult<FixtureItemMutation>> {
    if (!itemPayload(payload) || !rev(expected)) return invalid();
    if (expected < wardrobeRevision) return conflict();
    const wanted = JSON.parse(JSON.stringify(payload)) as FixtureItemInput;
    const body = sample ? { sample: "blue-tee", expectedWardrobeRevision: expected }
      : { item: wanted, expectedWardrobeRevision: expected };
    return request("POST", "/wardrobe", body, 201,
      (v): v is FixtureItemMutation => {
        const r = rec(v, ["wardrobeRevision", "item"]);
        return !!r && rev(r.wardrobeRevision) && nextRev(r.wardrobeRevision, expected)
          && r.wardrobeRevision >= wardrobeRevision && item(r.item) && r.item.revision === 1
          && !items.has(r.item.id) && !tombstones.has(r.item.id) && samePayload(r.item, wanted);
        }, v => rememberWardrobe({ wardrobeRevision: v.wardrobeRevision, items: [v.item] }));
  }
  return {
    previewSample: (id, revision) => {
      if (!isId(id) || !rev(revision, 1)) return invalid();
      const current = () => !needsReload.wardrobe && !tombstones.has(id) && priorRevision(id) === revision;
      if (!current()) return conflict();
      return request<SamplePreview>("GET", "/wardrobe/" + id + "/preview/" + revision, undefined, 200,
        (v): v is SamplePreview => {
          const r = rec(v, ["id", "revision", "png"]);
          if (!current() || !r || r.id !== id || r.revision !== revision || typeof r.png !== "string"
              || r.png.length > 10924 || !r.png.startsWith("iVBORw0KGgoAAAANSUhEUgAAAEAAAABA")) return false;
          const bytes = atob(r.png);
          return bytes.length <= 8192 && btoa(bytes) === r.png && bytes.endsWith("IEND\xaeB\x60\x82");
        }).then(async (result): Promise<FixtureResult<SamplePreview>> => {
          if (!result.ok) return result;
          if (!active()) return fail("stale");
          if (!current()) return conflict();
          // A plausible PNG header and trailer do not prove the browser can render it.
          if (typeof Image === "undefined") return fail("unavailable");
          const image = new Image();
          image.src = "data:image/png;base64," + result.value.png;
          try {
            await image.decode();
          } catch {
            return fail(active() ? "invalid" : "stale");
          }
          if (!active()) return fail("stale");
          if (!current()) return conflict();
          return image.naturalWidth === 64 && image.naturalHeight === 64 ? result : fail("invalid");
        });
    },
    listWardrobe: () => request("GET", "/wardrobe", undefined, 200,
      (v): v is FixtureWardrobe => wardrobe(v) && acceptWardrobe(v), rememberFullWardrobe),
    getItem: id => !isId(id) ? invalid() : request("GET", "/wardrobe/" + id, undefined, 200,
      (v): v is FixtureItem => item(v) && v.id === id && acceptItem(v), rememberItem),
    createItem: (payload, expected) => create(payload, expected, false),
    createSampleTop: expected => create({
      name: "Generated blue tee", category: "top", color: "blue", warmth: 1,
      styles: ["casual"], occasions: ["work"], available: true,
    }, expected, true),
    updateItem: (id, payload, expected, expectedItem) => {
      if (!isId(id) || !itemPayload(payload) || !rev(expected) || !rev(expectedItem, 1) || expectedItem > expected) return invalid();
      if (expected < wardrobeRevision || expectedItem < priorRevision(id)) return conflict();
      const wanted = JSON.parse(JSON.stringify(payload)) as FixtureItemInput;
      return request("PUT", "/wardrobe/" + id, { item: wanted, expectedWardrobeRevision: expected, expectedItemRevision: expectedItem }, 200,
        (v): v is FixtureItemMutation => {
          const r = rec(v, ["wardrobeRevision", "item"]);
          return !!r && rev(r.wardrobeRevision) && nextRev(r.wardrobeRevision, expected)
            && r.wardrobeRevision >= wardrobeRevision && item(r.item) && r.item.id === id
            && nextRev(r.item.revision, expectedItem) && r.item.revision <= r.wardrobeRevision && acceptItem(r.item) && samePayload(r.item, wanted);
        }, v => rememberWardrobe({ wardrobeRevision: v.wardrobeRevision, items: [v.item] }));
    },
    deleteItem: (id, expected, expectedItem) => {
      if (!isId(id) || !rev(expected) || !rev(expectedItem, 1) || expectedItem > expected) return invalid();
      if (expected < wardrobeRevision || expectedItem < priorRevision(id)) return conflict();
      return request("DELETE", "/wardrobe/" + id, { expectedWardrobeRevision: expected, expectedItemRevision: expectedItem }, 200,
        (v): v is FixtureDeletion => {
          const r = rec(v, ["wardrobeRevision", "deleted"]);
          return !!r && rev(r.wardrobeRevision) && nextRev(r.wardrobeRevision, expected)
            && r.wardrobeRevision >= wardrobeRevision && deleted(r.deleted) && r.deleted.id === id
            && nextRev(r.deleted.revision, expectedItem) && r.deleted.revision <= r.wardrobeRevision && !tombstones.has(id);
        }, v => { wardrobeRevision = v.wardrobeRevision; tombstones.set(id, { revision: v.deleted.revision, confirmed: true }); });
    },
    getProfile: () => request("GET", "/profile", undefined, 200,
      (v): v is FixtureProfile => profile(v) && acceptProfile(v), rememberProfile),
    setProfile: (payload, expected) => {
      if (!profilePayload(payload) || !rev(expected)) return invalid();
      if (expected < profileRevision) return conflict();
      const wanted = JSON.parse(JSON.stringify(payload)) as FixtureProfileInput;
      return request("PUT", "/profile", { profile: wanted, expectedProfileRevision: expected }, 200,
        (v): v is FixtureProfile => profile(v) && nextRev(v.profileRevision, expected)
          && v.profileRevision >= profileRevision && sameProfile(v.profile, wanted),
        rememberProfile);
    },
    clearProfile: expected => {
      if (!rev(expected)) return invalid();
      if (expected < profileRevision) return conflict();
      return request("DELETE", "/profile", { expectedProfileRevision: expected }, 200,
        (v): v is FixtureProfile => profile(v) && nextRev(v.profileRevision, expected) && v.profileRevision >= profileRevision && v.profile === null,
        rememberProfile);
    },
    exportWardrobe: () => request("GET", "/export", undefined, 200,
      (v): v is FixtureExport => exported(v) && acceptWardrobe(v) && acceptProfile(v)
        && acceptTombstones(v), v => {
          rememberFullWardrobe(v); rememberProfile(v); for (const t of v.tombstones) tombstones.set(t.id, { revision: t.revision, confirmed: true });
        }),
  };
}
