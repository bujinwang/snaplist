/**
 * The bytes half of the two-step upload (E6-T3; the real captured photo since E6-T2).
 *
 * `POST /v1/items` returns a signed `upload_url`; the photo is PUT to it separately. The signed
 * route is unauthenticated (the signature is the capability) and accepts four image types —
 * `image/jpeg` among them. The explicit `content-type` header is mandatory: the native upload
 * API sets none of its own, and a PUT without it is a 415 (`apps/api/routers/uploads.py`).
 *
 * Native and web take different paths:
 *   - Native: `FileSystem.uploadAsync(..., BINARY_CONTENT)` streams the staged file;
 *   - Web: `uploadAsync` is unavailable, so the source is read with `fetch`, turned into a
 *     blob, and PUT with `fetch`. A camera capture on web is already a `data:` URI, which the
 *     same `fetch` reads — there is no separate path for it.
 *
 * A 2xx is success. A 409 means the item was already processed (a retry after the worker
 * finished); the caller treats that as "bytes are there, poll the job". Every other status is
 * parsed into the standard `ApiError` envelope.
 */

import * as FileSystem from "expo-file-system";
import { Platform } from "react-native";

import { ApiError, parseApiError } from "./apiCore";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function uploadOnWeb(
  uploadUrl: string,
  sourceUri: string,
  contentType: string,
): Promise<void> {
  let blob: Blob;
  try {
    const source = await fetch(sourceUri);
    if (!source.ok) {
      throw new Error(`staged photo could not be read (HTTP ${source.status})`);
    }
    blob = await source.blob();
  } catch (error) {
    throw new ApiError(
      0,
      "internal",
      `Web upload could not read the staged photo: ${errorMessage(error)}`,
    );
  }

  let response: Response;
  try {
    response = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "content-type": contentType },
      body: blob,
    });
  } catch (error) {
    throw new ApiError(0, "internal", `Upload request failed: ${errorMessage(error)}`);
  }

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw parseApiError(response.status, body);
  }
}

async function uploadOnNative(
  uploadUrl: string,
  sourceUri: string,
  contentType: string,
): Promise<void> {
  let result: FileSystem.FileSystemUploadResult;
  try {
    result = await FileSystem.uploadAsync(uploadUrl, sourceUri, {
      httpMethod: "PUT",
      uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
      // Mandatory: the native layer does not infer a type from the file name, and the API
      // answers 415 when it is missing.
      headers: { "content-type": contentType },
    });
  } catch (error) {
    throw new ApiError(0, "internal", `Upload failed: ${errorMessage(error)}`);
  }

  if (result.status < 200 || result.status >= 300) {
    throw parseApiError(result.status, result.body);
  }
}

/** PUT the staged bytes at `sourceUri` to the signed `uploadUrl`. */
export async function uploadSource(
  uploadUrl: string,
  sourceUri: string,
  contentType: string,
): Promise<void> {
  if (Platform.OS === "web") {
    return uploadOnWeb(uploadUrl, sourceUri, contentType);
  }
  return uploadOnNative(uploadUrl, sourceUri, contentType);
}
