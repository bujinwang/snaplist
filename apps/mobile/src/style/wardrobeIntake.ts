/**
 * Explicit, local mock-only seller-draft -> personal wardrobe PREVIEW.
 *
 * IMPORTANT: the actual seller DraftItem has no owner or revision, and its persisted queue
 * is deliberately install-local, not subject-scoped (see offline/storage.ts). Visibility in
 * that queue, even under a ready mock session, is NOT ownership evidence. A future UI must
 * obtain a separate trusted CURRENT-session capture binding at the synthetic capture boundary
 * and a current selection generation token, changing on every selection/source mutation or
 * removal, including A -> B -> A. It must never retroactively bind existing/historical drafts
 * to the current subject. Until that boundary is implemented and verified, the raw queue
 * alone cannot enable this adapter.
 *
 * This is not authentication, authorization, an asset copy, a migration or a persistence
 * function. No photo bytes, URLs, model images, financial/listing data or seller mutations.
 * The input source is a caller-bound exact synthetic draft, not a live AssetPack response.
 * Both preview and acceptance are foreground operations requiring current scope. After
 * acceptance, any consumer must fence identity/selection again before displaying or committing
 * a personal item. Keep all provenance/fields in memory; do not log or persist free-text or
 * synthetic owner identifiers as proof of real ownership.
 */
import type { DraftItem, GarmentCategory } from "../lib/types";
import type { LocalStyleSession } from "./storage";
import type { Category, WardrobeItem } from "./types";

/** Must come from the user's current explicit selection; no fallback to a sole ready draft. */
export interface WardrobeIntakeSelection {
  itemId: string;
  revision: string;
}

/**
 * Caller-supplied local fixture binding from a trusted, observed current-epoch synthetic capture.
 * Not self-authenticating; there is intentionally no helper constructing this from DraftItem.
 * The capture-bound owner must remain unchanged; the revision must reflect the current selected
 * source content and selection generation, not be minted from a stale render.
 */
export interface BoundMockSellerDraft {
  origin: "observed_current_mock_capture";
  ownerSubject: string;
  ownerEpoch: string;
  itemId: string;
  revision: string;
  draft: DraftItem;
}

type SupportedSellerCategory = Exclude<GarmentCategory, "other">;
export interface WardrobeIntakeProvenance {
  kind: "mock_seller_draft_preview";
  ownerSubject: string;
  ownerEpoch: string;
  sourceItemId: string;
  sourceRevision: string;
  sourceCreatedAt: string;
}
export interface WardrobeIntakePreview {
  provenance: WardrobeIntakeProvenance;
  /** Illustrative seller mock metadata only, never confirmed personal attributes. */
  sellerSample: { category: SupportedSellerCategory; colors: string[] };
  requiresManualConfirmation: true;
}
export interface WardrobeIntakeConfirmation {
  /** Explicitly affirmed personal ownership/use; a seller stock item is not automatically a closet item. */
  confirmsOwnedForPersonalWear: true;
  /** All fields including deliberately empty tag arrays were manually confirmed by the user. */
  confirmsPersonalFields: true;
  /** Fresh, local personal wardrobe identifier allocated by the caller, never the source ID. */
  id: string;
  name: string;
  category: Category;
  color: string;
  warmth: 0 | 1 | 2 | 3;
  styles: string[];
  occasions: string[];
  available: boolean;
}
type IntakeFailure =
  { status: "blocked" | "invalid" | "stale" | "ineligible" };
export type WardrobeIntakePreviewResult =
  | IntakeFailure
  | { status: "preview"; preview: WardrobeIntakePreview };
export type WardrobeIntakeAcceptance =
  | IntakeFailure
  | { status: "confirmation_required" | "duplicate_personal_id" }
  | { status: "accepted_preview"; item: WardrobeItem; provenance: WardrobeIntakeProvenance };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OWNER = /^anon_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const UNKNOWN_FIELD = /^(?:unknown|unset|other|n\/?a|none)$/i;
const SELLER_CATEGORIES: readonly SupportedSellerCategory[] =
  ["top", "bottom", "dress", "outerwear", "shoe", "accessory"];
const PERSONAL_CATEGORIES: readonly Category[] =
  ["top", "bottom", "dress", "outerwear", "shoes", "bag", "accessory"];
const DRAFT_FIELDS = new Set<string>([
  "item_id", "server_item_id", "server_job_id", "idempotency_key", "source_uri",
  "photo_content_type", "photo_byte_size", "photo_sha256", "photo_filename", "upload_state",
  "last_error", "capture_mode", "batch_index", "capture_source", "originalColor", "prettifiedColor",
  "status", "reason_code", "attributes", "shutter_at", "job_latency_ms", "prettify_latency_ms",
  "attrs_latency_ms", "on_model_state", "on_model_urls", "on_model_error", "vton_status",
  "vton_reason_code", "created_at", "retry_count", "blocked_by_quota",
]);
const ATTRIBUTE_FIELDS = new Set<string>([
  "category", "subcategory", "colors", "pattern", "material", "fit", "era", "brand",
  "size_label", "condition", "defects", "measurements", "keywords", "confidence",
  "needs_review", "model_version",
]);
const NO_ASSET_FIELDS = [
  "server_item_id", "server_job_id", "source_uri", "photo_content_type", "photo_byte_size",
  "photo_sha256", "photo_filename", "upload_state", "shutter_at",
  // Not part of the DraftItem wire shape, but never accept an accidentally attached AssetPack.
  "prettified_url", "cutout_url",
] as const;

function uuid(value: unknown): value is string {
  return typeof value === "string" && value.length === 36 && UUID.test(value);
}
function owner(value: unknown): value is string {
  // Keep exact subject equality (no normalization or case-insensitive identity comparison).
  return typeof value === "string" && value.length === 41 && OWNER.test(value) && value.startsWith("anon_");
}
function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max &&
    value.trim() === value && !CONTROL.test(value);
}
function token(value: unknown): value is string {
  // Explicit opaque generation token, not an asset URL, a path or a copied draft snapshot.
  return text(value, 128) && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
}
function knownText(value: unknown, max: number): value is string {
  return text(value, max) && !UNKNOWN_FIELD.test(value);
}
function plain(value: unknown): value is object {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function onlyKnownFields(value: object, allowed: ReadonlySet<string>): boolean {
  return Reflect.ownKeys(value).every((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return typeof key === "string" && allowed.has(key) &&
      descriptor !== undefined && "value" in descriptor && descriptor.enumerable;
  });
}
/** Reject accessors instead of reading potentially unexpected data. Missing optionals are undefined. */
function own(value: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor === undefined) return undefined;
  if (!("value" in descriptor) || !descriptor.enumerable) throw new Error("non-data field");
  return descriptor.value;
}
function exact(value: unknown, fields: readonly string[]): value is Record<string, unknown> {
  if (!plain(value)) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length === fields.length && fields.every((field) => {
    const descriptor = Object.getOwnPropertyDescriptor(value, field);
    return descriptor !== undefined && "value" in descriptor && descriptor.enumerable;
  });
}
function dense<T>(value: unknown, max: number, valid: (entry: unknown) => entry is T): T[] | null {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length > max ||
      Reflect.ownKeys(value).length !== value.length + 1) return null;
  const out: T[] = [];
  for (let i = 0; i < value.length; i++) {
    const entry = own(value, String(i));
    if (!valid(entry)) return null;
    out.push(entry);
  }
  return out;
}
function tags(value: unknown): string[] | null {
  const out = dense(value, 32, (entry): entry is string => knownText(entry, 64));
  if (!out || new Set(out.map((entry) => entry.toLowerCase())).size !== out.length) return null;
  return out;
}
function timestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.startsWith("0000-") || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  // Parse and round-trip the supplied source timestamp only; no current clock or timezone.
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString() === value;
}

/** Take a narrow copy of eligible mock sample fields; never copy the actual seller object. */
function safeSample(draft: unknown, selectedId: string): { createdAt: string; category: SupportedSellerCategory; colors: string[] } | null {
  if (!plain(draft) || own(draft, "item_id") !== selectedId || own(draft, "status") !== "done") return null;
  // Reject unknown DraftItem fields (including accidental nested AssetPacks/capabilities),
  // not just known live-photo properties. Only this frozen mobile shape is supported.
  if (!onlyKnownFields(draft, DRAFT_FIELDS)) return null;
  const quota = own(draft, "blocked_by_quota");
  if (quota !== undefined && quota !== false) return null;
  const capture = own(draft, "capture_source");
  // The existing unconfigured mock capture leaves capture_source unset. Only the separate
  // trusted current mock-capture binding permits this historical representation.
  if (capture !== undefined && capture !== "mock") return null;
  if (NO_ASSET_FIELDS.some((field) => own(draft, field) !== undefined)) return null;
  const onModelUrls = dense(own(draft, "on_model_urls"), 0, (entry): entry is never => false);
  if (!onModelUrls) return null;
  const createdAt = own(draft, "created_at");
  if (!timestamp(createdAt)) return null;
  const attrs = own(draft, "attributes");
  if (!plain(attrs) || !onlyKnownFields(attrs, ATTRIBUTE_FIELDS) ||
      own(attrs, "model_version") !== "vlm:mock:1.0") return null;
  const category = own(attrs, "category");
  if (typeof category !== "string" || !(SELLER_CATEGORIES as readonly string[]).includes(category)) return null;
  const colors = dense(own(attrs, "colors"), 3, (entry): entry is string => knownText(entry, 64));
  if (!colors || colors.length < 1 || new Set(colors.map((entry) => entry.toLowerCase())).size !== colors.length) return null;
  // A pending seller category/color review must be resolved there rather than disguised as
  // valid source metadata. Other seller listing fields remain entirely outside this bridge.
  const needsReview = dense(own(attrs, "needs_review"), 64, (entry): entry is string => text(entry, 64));
  if (!needsReview || needsReview.some((entry) => ["category", "color", "colors"].includes(entry.toLowerCase()))) return null;
  return { createdAt, category: category as SupportedSellerCategory, colors };
}

export function prepareWardrobeIntakePreview(
  session: LocalStyleSession,
  selection: WardrobeIntakeSelection | null,
  source: BoundMockSellerDraft | null,
): WardrobeIntakePreviewResult {
  try {
    if (!exact(session, ["ready", "mode", "subject", "isAnon", "epoch"]) ||
        session.ready !== true || session.mode !== "mock" || session.isAnon !== true ||
        !owner(session.subject) || !token(session.epoch)) return { status: "blocked" };
    if (!exact(selection, ["itemId", "revision"]) || !uuid(selection.itemId) ||
        !token(selection.revision)) return { status: "invalid" };
    // Unbound historical/local queue rows, live AssetPacks and spoofed/missing owner scope
    // are refused before draft attributes are inspected.
    if (!exact(source, ["origin", "ownerSubject", "ownerEpoch", "itemId", "revision", "draft"]) ||
        source.origin !== "observed_current_mock_capture" || source.ownerSubject !== session.subject ||
        source.ownerEpoch !== session.epoch) return { status: "blocked" };
    if (source.itemId !== selection.itemId || source.revision !== selection.revision) return { status: "stale" };
    if (!plain(source.draft) || own(source.draft, "item_id") !== selection.itemId) return { status: "stale" };
    const sample = safeSample(source.draft, selection.itemId);
    if (!sample) return { status: "ineligible" };
    return {
      status: "preview",
      preview: {
        provenance: {
          kind: "mock_seller_draft_preview",
          ownerSubject: session.subject,
          ownerEpoch: session.epoch,
          sourceItemId: selection.itemId,
          sourceRevision: selection.revision,
          sourceCreatedAt: sample.createdAt,
        },
        sellerSample: { category: sample.category, colors: sample.colors },
        requiresManualConfirmation: true,
      },
    };
  } catch {
    return { status: "invalid" };
  }
}

/** Compare all narrow preview data, never serialize or keep any actual seller attributes/assets. */
function samePreview(value: unknown, expected: WardrobeIntakePreview): boolean {
  if (!exact(value, ["provenance", "sellerSample", "requiresManualConfirmation"]) ||
      value.requiresManualConfirmation !== true ||
      !exact(value.provenance, ["kind", "ownerSubject", "ownerEpoch", "sourceItemId", "sourceRevision", "sourceCreatedAt"]) ||
      !exact(value.sellerSample, ["category", "colors"])) return false;
  const source = value.provenance;
  const e = expected.provenance;
  if (source.kind !== e.kind || source.ownerSubject !== e.ownerSubject || source.ownerEpoch !== e.ownerEpoch ||
      source.sourceItemId !== e.sourceItemId || source.sourceRevision !== e.sourceRevision ||
      source.sourceCreatedAt !== e.sourceCreatedAt || value.sellerSample.category !== expected.sellerSample.category) return false;
  const colors = dense(value.sellerSample.colors, 3, (entry): entry is string => knownText(entry, 64));
  return !!colors && colors.length === expected.sellerSample.colors.length &&
    colors.every((entry, i) => entry === expected.sellerSample.colors[i]);
}

/**
 * Validate the still-current narrow preview and manually confirmed personal fields. No default
 * category translation (e.g. seller shoe -> personal shoes, accessory -> bag), no default color,
 * inferred warmth or style tags, and no existing item overwrite. The occupied IDs must be
 * the current personal dataset. A future committing caller must fence that dataset/version
 * and prevent repeated acceptance of a consumed source preview; this stateless operation
 * neither allocates IDs nor writes a transfer receipt. The accepted result remains a local
 * preview DTO, not permission or an actual/persisted transfer.
 */
export function acceptWardrobeIntakePreview(
  session: LocalStyleSession,
  selection: WardrobeIntakeSelection | null,
  source: BoundMockSellerDraft | null,
  preview: WardrobeIntakePreview,
  confirmation: WardrobeIntakeConfirmation,
  occupiedPersonalIds: readonly string[],
): WardrobeIntakeAcceptance {
  try {
    const current = prepareWardrobeIntakePreview(session, selection, source);
    if (current.status !== "preview") return current;
    if (!samePreview(preview, current.preview)) return { status: "stale" };
    if (!exact(confirmation, ["confirmsOwnedForPersonalWear", "confirmsPersonalFields", "id", "name",
      "category", "color", "warmth", "styles", "occasions", "available"])) return { status: "invalid" };
    if (confirmation.confirmsOwnedForPersonalWear !== true || confirmation.confirmsPersonalFields !== true) {
      return { status: "confirmation_required" };
    }
    const { id, name, category, color, warmth, available } = confirmation;
    if (!text(id, 128) || !knownText(name, 120) || typeof category !== "string" ||
        !(PERSONAL_CATEGORIES as readonly string[]).includes(category) ||
        !knownText(color, 64) || (warmth !== 0 && warmth !== 1 && warmth !== 2 && warmth !== 3) ||
        Object.is(warmth, -0) || typeof available !== "boolean") return { status: "invalid" };
    const styles = tags(confirmation.styles), occasions = tags(confirmation.occasions);
    const occupied = dense(occupiedPersonalIds, 1000, (entry): entry is string => text(entry, 128));
    if (!styles || !occasions || !occupied) return { status: "invalid" };
    const identity = (value: string) => uuid(value) ? value.toLowerCase() : value;
    const occupiedKeys = occupied.map(identity);
    if (new Set(occupiedKeys).size !== occupiedKeys.length) return { status: "invalid" };
    const key = identity(id);
    if (key === identity(current.preview.provenance.sourceItemId) || occupiedKeys.includes(key)) {
      return { status: "duplicate_personal_id" };
    }
    return {
      status: "accepted_preview",
      item: { id, name, category: category as Category, color, warmth, styles, occasions, available },
      provenance: { ...current.preview.provenance },
    };
  } catch {
    return { status: "invalid" };
  }
}
