/**
 * Turning one camera frame into the three things `POST /v1/items` needs (E6-T2).
 *
 * The camera hands back a URI. The create request needs `content_type`, `byte_size` and
 * `source_sha256` describing the bytes that will be PUT to the signed upload URL — and the
 * upload itself needs a URI that still resolves after a force-quit. This module is that bridge:
 *
 *   1. **Persist** the photo into `documentDirectory` (app-private, survives process exit).
 *      The camera writes into the OS cache (`Camera/…`), and the OS may evict it; a draft row
 *      pointing at an evicted file is a photo that was lost, which is the E6-T5 invariant this
 *      must not break. The old fixture was staged in `cacheDirectory` and re-written on demand;
 *      a real photo cannot be regenerated, so it goes to the durable directory instead.
 *   2. **Read** those bytes back and compute the real size and digest (`./photoBytes`).
 *   3. **Describe** the file: content type from the URI/extension, a stable filename.
 *
 * Web is different: `takePictureAsync` on web returns a `data:` URI (no filesystem), so the
 * bytes are decoded from base64 in memory and `upload.ts` PUTs the blob. There is nothing to
 * persist — `localStorage` is the draft backend there, and the data URI is stored on the draft
 * itself, which is the same durability the queue already has.
 *
 * Every function takes its file-system operations as an injectable port so the node suite can
 * run the real logic against a controllable double (`test/capture-photo.test.mjs`) without a
 * device. The default port is the static `expo-file-system` import Metro follows.
 */

import * as FileSystem from "expo-file-system";

import { base64ToBytes, sha256Hex } from "./photoBytes";

/** The wire description of the captured bytes (`CreateItemInput` in `apiCore.ts`). */
export interface PhotoDescriptor {
  /** The URI to PUT. Durable on native (`documentDirectory`), a `data:` URI on web. */
  uri: string;
  content_type: string;
  byte_size: number;
  source_sha256: string;
  filename: string;
}

/** Content types the API's signed upload accepts (`apps/api/storage.py`). */
export const ACCEPTED_PHOTO_CONTENT_TYPES: readonly string[] = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/heic",
];

const EXTENSION_BY_CONTENT_TYPE: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/heic": "heic",
};

/**
 * `content_type` for a captured photo.
 *
 * `takePictureAsync` defaults to JPEG on native. The web canvas path defaults to PNG, which is
 * why the screen passes `imageType: "jpg"`; a `data:` URI still declares its own type in the
 * header, and that header wins. An unknown extension is assumed JPEG because that is what the
 * camera writes.
 */
export function contentTypeForUri(uri: string): string {
  if (uri.startsWith("data:")) {
    const comma = uri.indexOf(",");
    const header = (comma === -1 ? uri : uri.slice(0, comma)).slice("data:".length);
    const semicolon = header.indexOf(";");
    const declared = (semicolon === -1 ? header : header.slice(0, semicolon))
      .trim()
      .toLowerCase();
    return ACCEPTED_PHOTO_CONTENT_TYPES.includes(declared) ? declared : "image/jpeg";
  }

  const withoutQuery = uri.split(/[?#]/)[0] ?? uri;
  const dot = withoutQuery.lastIndexOf(".");
  const extension = dot === -1 ? "" : withoutQuery.slice(dot + 1).toLowerCase();
  switch (extension) {
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    case "heic":
    case "heif":
      return "image/heic";
    case "jpg":
    case "jpeg":
    default:
      return "image/jpeg";
  }
}

/** Filename sent on the create; the API only uses it for display/logs (`max_length=255`). */
export function filenameForContentType(contentType: string): string {
  const extension = EXTENSION_BY_CONTENT_TYPE[contentType] ?? "jpg";
  return `capture.${extension}`;
}

/**
 * A `data:` URI's bytes are its base64 payload; the digest and size are of the decoded bytes,
 * which is what the worker will read after the PUT.
 */
function describeDataUri(dataUri: string): PhotoDescriptor {
  const contentType = contentTypeForUri(dataUri);
  const bytes = base64ToBytes(dataUri);
  return {
    uri: dataUri,
    content_type: contentType,
    byte_size: bytes.length,
    source_sha256: sha256Hex(bytes),
    filename: filenameForContentType(contentType),
  };
}

/** The file-system operations this module needs; injectable for tests. */
export interface PhotoFileSystem {
  readonly documentDirectory: string | null;
  getInfoAsync(uri: string): Promise<{ exists: boolean }>;
  readAsStringAsync(
    uri: string,
    options: { encoding: FileSystem.EncodingType },
  ): Promise<string>;
  copyAsync(options: { from: string; to: string }): Promise<void>;
  makeDirectoryAsync(uri: string, options: { intermediates: boolean }): Promise<void>;
  deleteAsync(uri: string, options: { idempotent: boolean }): Promise<void>;
}

/** The real implementation: the statically imported expo-file-system module. */
export const expoPhotoFileSystem: PhotoFileSystem = {
  get documentDirectory() {
    return FileSystem.documentDirectory;
  },
  getInfoAsync: (uri) => FileSystem.getInfoAsync(uri),
  readAsStringAsync: (uri, options) => FileSystem.readAsStringAsync(uri, options),
  copyAsync: (options) => FileSystem.copyAsync(options),
  makeDirectoryAsync: (uri, options) => FileSystem.makeDirectoryAsync(uri, options),
  deleteAsync: (uri, options) => FileSystem.deleteAsync(uri, options),
};

/** Directory (under `documentDirectory`) holding captured originals. */
export const CAPTURE_DIRECTORY_NAME = "captures";

/**
 * Persist `sourceUri` under `documentDirectory/captures/<itemId>.<ext>` and return the new URI.
 *
 * Idempotent: an existing destination is reused, so a retry after a failed upload does not copy
 * the photo again (a re-copy would only risk a half-written file). `sourceUri` may be the
 * camera's cache URI, a `data:` URI (web), or a URI already inside `documentDirectory`
 * (a resumed draft) — only the first is copied.
 */
export async function stageCapturedPhoto(
  sourceUri: string,
  itemId: string,
  fs: PhotoFileSystem = expoPhotoFileSystem,
): Promise<string> {
  if (sourceUri.startsWith("data:")) {
    // Web: nothing to persist; the data URI is the durable artefact (stored on the draft).
    return sourceUri;
  }

  const directory = fs.documentDirectory;
  if (!directory) {
    // No durable backend on this platform. Returning the source keeps the capture usable for
    // this session rather than throwing away a photo the seller just took.
    return sourceUri;
  }

  const contentType = contentTypeForUri(sourceUri);
  const extension = EXTENSION_BY_CONTENT_TYPE[contentType] ?? "jpg";
  const folder = `${directory}${CAPTURE_DIRECTORY_NAME}/`;
  const destination = `${folder}${itemId}.${extension}`;

  if (sourceUri === destination) return destination;

  const destinationInfo = await fs.getInfoAsync(destination);
  if (destinationInfo.exists) return destination;

  const folderInfo = await fs.getInfoAsync(folder);
  if (!folderInfo.exists) {
    await fs.makeDirectoryAsync(folder, { intermediates: true });
  }

  await fs.copyAsync({ from: sourceUri, to: destination });
  return destination;
}

/**
 * Read a native file back and describe it.
 *
 * The base64 read is the only way the legacy expo-file-system API exposes file bytes to JS;
 * `FileSystem.uploadAsync` streams the file itself, so the bytes are read here purely to
 * compute the digest — never to upload them.
 */
async function describeNativeFile(
  uri: string,
  fs: PhotoFileSystem,
): Promise<PhotoDescriptor> {
  const base64 = await fs.readAsStringAsync(uri, {
    encoding: FileSystem.EncodingType.Base64,
  });
  const bytes = base64ToBytes(base64);
  if (bytes.length === 0) {
    throw new Error("The captured photo is empty; refusing to describe zero bytes.");
  }
  const contentType = contentTypeForUri(uri);
  return {
    uri,
    content_type: contentType,
    byte_size: bytes.length,
    source_sha256: sha256Hex(bytes),
    filename: filenameForContentType(contentType),
  };
}

/**
 * Describe the bytes at `uri` for `POST /v1/items`.
 *
 * The URI decides how the bytes are reached (a `data:` URI is self-describing; anything else
 * is a file read), not what the caller believes the platform is — so a web build that somehow
 * got a `file://` URI still fails loudly instead of describing nothing.
 */
export async function describeCapturedPhoto(
  uri: string,
  fs: PhotoFileSystem = expoPhotoFileSystem,
): Promise<PhotoDescriptor> {
  if (uri.startsWith("data:")) return describeDataUri(uri);
  return describeNativeFile(uri, fs);
}

/**
 * Stage + describe in one call — what the capture path uses.
 *
 * The stage step runs first: the descriptor must describe the file that will still exist after
 * a force-quit, not the camera's temporary one.
 */
export async function prepareCapturedPhoto(
  sourceUri: string,
  itemId: string,
  fs: PhotoFileSystem = expoPhotoFileSystem,
): Promise<PhotoDescriptor> {
  const stagedUri = await stageCapturedPhoto(sourceUri, itemId, fs);
  return describeCapturedPhoto(stagedUri, fs);
}

/**
 * Delete the staged original for a draft that is being removed (E6-T5 lifecycle).
 *
 * A full-resolution phone JPEG is several megabytes. `stageCapturedPhoto` writes it to the
 * durable directory precisely so it survives a force-quit, but that also means nothing evicts
 * it: without this, every Remove leaks a photo forever and a long-lived install fills its disk.
 *
 * **Safety guard.** It deletes only a `file://` URI that lives directly inside
 * `documentDirectory/captures/`. A `data:` URI (web) has no file. Any other URI — a camera cache
 * path, a corrupt or hand-edited draft, a path outside the capture directory — is left alone: a
 * draft row is not a capability to delete arbitrary files, and the one time this runs on bad
 * data it must fail safe (leak a file) rather than delete something the app did not create.
 *
 * **Never throws.** The caller is removing a draft the seller asked to discard; a failed delete
 * (already gone, read-only, no FS) must not stop the removal or surface an error. It returns
 * whether a delete was attempted-and-succeeded, for logging only.
 */
export async function removeCapturedPhoto(
  uri: string | undefined,
  fs: PhotoFileSystem = expoPhotoFileSystem,
): Promise<boolean> {
  if (!uri || !uri.startsWith("file://")) return false;
  const directory = fs.documentDirectory;
  if (!directory) return false;

  const folder = `${directory}${CAPTURE_DIRECTORY_NAME}/`;
  // Require the URI to be a direct child of the capture folder, so `../` and sibling paths are
  // rejected. The item id is the filename stem; the extension is one of the known image types.
  if (!uri.startsWith(folder)) return false;
  const rest = uri.slice(folder.length);
  if (rest.length === 0 || rest.includes("/")) return false;

  try {
    await fs.deleteAsync(uri, { idempotent: true });
    return true;
  } catch {
    return false;
  }
}
