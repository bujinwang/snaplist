/**
 * Staging the committed photo fixture so the upload transport has a real URI (E6-T3).
 *
 * Native:
 *   `expo-file-system` writes the base64 fixture into `cacheDirectory` and returns a
 *   `file://` URI. `FileSystem.uploadAsync` can only stream a local file, never an in-memory
 *   string, so this step is what makes the two-step upload possible on a device.
 *
 * Web:
 *   `uploadAsync` does not exist and `cacheDirectory` is null, so the fixture is addressed as a
 *   `data:` URI. `upload.ts` then reads it with `fetch` and PUTs the resulting blob.
 *
 * The URI is re-checked on every call. The cache directory is allowed to evict files between
 * launches, and a stale URI would turn a retry into a silent 0-byte upload; rewriting a 287-byte
 * fixture is cheaper than that failure.
 */

import * as FileSystem from "expo-file-system";
import { Platform } from "react-native";

import {
  FIXTURE_CONTENT_TYPE,
  FIXTURE_JPEG_BASE64,
  FIXTURE_JPEG_BYTE_SIZE,
  FIXTURE_JPEG_SHA256,
  FIXTURE_FILENAME,
} from "./fixturePhoto";

export {
  FIXTURE_CONTENT_TYPE,
  FIXTURE_JPEG_BYTE_SIZE as FIXTURE_BYTE_SIZE,
  FIXTURE_JPEG_SHA256 as FIXTURE_SHA256,
  FIXTURE_FILENAME,
  FIXTURE_JPEG_BASE64,
};

/** `data:` URI used on web; a browser can `fetch` it into a blob for the PUT. */
export const FIXTURE_DATA_URI = `data:${FIXTURE_CONTENT_TYPE};base64,${FIXTURE_JPEG_BASE64}`;

/** A native `file://` URI (staged into the cache) or the web `data:` URI. */
export async function ensureFixtureSourceUri(): Promise<string> {
  if (Platform.OS === "web") {
    return FIXTURE_DATA_URI;
  }

  const directory = FileSystem.cacheDirectory;
  if (!directory) {
    throw new Error(
      "expo-file-system reported no cacheDirectory; the capture fixture cannot be staged on this platform.",
    );
  }

  const uri = `${directory}snaplist-capture-fixture.jpg`;
  const info = await FileSystem.getInfoAsync(uri);
  if (!info.exists) {
    await FileSystem.writeAsStringAsync(uri, FIXTURE_JPEG_BASE64, {
      encoding: FileSystem.EncodingType.Base64,
    });
  }
  return uri;
}
