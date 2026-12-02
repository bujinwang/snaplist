/**
 * Committed photo fixture (E6-T3).
 *
 * This build has no `expo-camera` dependency (see `docs/HANDOFF-mobile.md`), so the live
 * capture path uploads a real JPEG committed here instead of a camera frame. It is a 8x8
 * solid-colour JPEG: valid bytes the API can store and a worker can read, without adding an
 * asset that Metro cannot resolve.
 *
 * Why a base64 string and not an image file: the source scan in
 * `test/static-guards.test.mjs` bans a CommonJS module lookup in `src/`, and Metro does not
 * resolve an arbitrary path at runtime. A statically imported constant is the one form that
 * works in both Metro and `node --test`.
 *
 * The size and digest describe the decoded bytes exactly. They are constants, not computed at
 * runtime, because Hermes has no guaranteed `crypto.subtle`. `source_sha256` is accepted by
 * `POST /v1/items` (`apps/api/requests.py`) and is the dedupe key E3-T4 will read. A real
 * camera path must replace all three values with the bytes it actually captured.
 */

/** 8x8 JPEG, quality 85, colour #c9bfae (matches the mock original's palette). */
export const FIXTURE_JPEG_BASE64 =
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAUDBAQEAwUEBAQFBQUGBwwIBwcHBw8LCwkMEQ8SEhEPERETFhwXExQaFRERGCEYGh0dHx8fExciJCIeJBweHx7/2wBDAQUFBQcGBw4ICA4eFBEUHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh4eHh7/wAARCAAIAAgDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCzAJ5T/9k=";

/** Decoded byte length of `FIXTURE_JPEG_BASE64`. */
export const FIXTURE_JPEG_BYTE_SIZE = 287;

/** sha256 of the decoded bytes (`shasum -a 256`). Lowercase hex, per the request pattern. */
export const FIXTURE_JPEG_SHA256 =
  "c39d3e823b0e9af12653da88d5021c6cf0f908ee0ec25d492354ede59a3c8a39";

/** Wire metadata for the fixture. */
export const FIXTURE_CONTENT_TYPE = "image/jpeg";
export const FIXTURE_FILENAME = "capture.jpg";
