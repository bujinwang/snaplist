/**
 * "Can this device actually take the photo?" — the decision behind E6-T2's honest fallback.
 *
 * The camera is not always there: permission can be denied, a browser can have no camera, a
 * simulator can fail to mount one, and `CameraView.isAvailableAsync()` itself can reject. The
 * rule this module encodes is that **every one of those paths falls back to the mock capture
 * path and says so in the UI** — the screen never reports a capture that did not happen.
 *
 * Kept pure and dependency-free so the node suite can pin the whole matrix without a device
 * (`test/capture-photo.test.mjs`), which matters because none of these branches is reachable
 * from a machine that has a working camera.
 */

/** Why the screen is on the mock path instead of the camera. */
export type CaptureFallbackReason =
  | "permission_denied"
  | "permission_blocked"
  | "camera_unavailable"
  | "camera_error"
  | "offline_demo";

/** The subset of expo-camera's `PermissionResponse` this decision needs. */
export interface CameraPermissionSnapshot {
  granted: boolean;
  canAskAgain: boolean;
}

/** Platforms this app ships to (`env.ts`'s `PlatformName`). */
export type CapturePlatform = "ios" | "android" | "web";

/**
 * Whether the camera is usable on this platform, from the `CameraView.isAvailableAsync()`
 * probe.
 *
 * **Native must not use the probe.** `expo-camera@15`'s iOS and Android modules do not
 * implement `isAvailableAsync` at all (`CameraViewModule.swift` / `CameraViewModule.kt` expose
 * no such function), so the call rejects with `UnavailabilityError` on every real phone. Treating
 * that rejection as "no camera" would send every device down the mock path — the exact opposite
 * of this ticket. On native the honest availability signal is "the module loaded and the view
 * mounted": `onMountError` covers a device or simulator that cannot start a preview.
 *
 * On web the probe is real (`navigator.mediaDevices` presence) and a throw means no camera, so
 * it is authoritative there.
 *
 * @param platform `Platform.OS`.
 * @param probe The `isAvailableAsync()` result, or `null` when it threw / was not called.
 */
export function resolveCameraAvailability(
  platform: CapturePlatform,
  probe: boolean | null,
): boolean {
  if (platform === "web") return probe === true;
  return true;
}

export interface CaptureSourceInput {
  /** Browser-only explicit mock mode must never use/request a physical camera. */
  forcedDemo?: boolean;
  /**
   * Whether a camera can be used at all — normally `resolveCameraAvailability(...)`. `null`
   * means "not known yet"; it is deliberately NOT treated as available.
   */
  cameraAvailable: boolean | null;
  /** `null` while the permission query is still in flight. */
  permission: CameraPermissionSnapshot | null;
  /** Message from `onMountError`, when the preview failed to start. */
  mountError: string | null;
}

export type CaptureSourceDecision =
  | { kind: "camera" }
  | { kind: "mock"; reason: CaptureFallbackReason; note: string };

/**
 * Seller-facing note for each fallback. Plain language, no enum, no error code — the same rule
 * as `failureCopy.ts`. The note explains that the capture is a simulation, so a "Ready" row on
 * the mock path can never be mistaken for a photo that reached a server.
 */
export const FALLBACK_NOTE: Record<CaptureFallbackReason, string> = {
  permission_denied:
    "Camera access is off, so Capture is using the demo camera. Tap Capture to add a sample item; allow camera access in Settings to shoot real photos.",
  permission_blocked:
    "Camera access is blocked for SnapList. Capture is using the demo camera — enable the camera in Settings to shoot real photos.",
  camera_unavailable:
    "No camera is available on this device, so Capture is using the demo camera. Nothing is photographed or uploaded.",
  offline_demo:
    "Web mock mode: Capture adds a sample item only. No camera is accessed, photo taken, or image uploaded.",
  camera_error:
    "The camera could not start, so Capture is using the demo camera. Nothing is photographed or uploaded.",
};

/**
 * Decide whether the shutter uses the camera or the mock path.
 *
 * Order matters:
 *   0. explicit offline web demo outranks device state and permission;
 *   1. a mount error means the preview is dead even if the probe said "available";
 *   2. an unavailable / unprobeable camera is a fallback, never a silent success;
 *   3. no permission answer yet is NOT a fallback — the screen is still checking, and the
 *      caller renders a checking state rather than flashing mock copy;
 *   4. a denied permission is `permission_denied` while the OS still allows another prompt,
 *      and `permission_blocked` once it does not (Settings is the only way back).
 */
export function decideCaptureSource(input: CaptureSourceInput): CaptureSourceDecision {
  if (input.forcedDemo) {
    return { kind: "mock", reason: "offline_demo", note: FALLBACK_NOTE.offline_demo };
  }
  if (input.mountError) {
    return { kind: "mock", reason: "camera_error", note: FALLBACK_NOTE.camera_error };
  }
  if (input.cameraAvailable !== true) {
    return {
      kind: "mock",
      reason: "camera_unavailable",
      note: FALLBACK_NOTE.camera_unavailable,
    };
  }
  if (input.permission === null) {
    // Still asking. The caller keeps the "checking" state; this branch is only reached if it
    // asks too early, and treating it as mock would show fallback copy for a working camera.
    return { kind: "camera" };
  }
  if (input.permission.granted) return { kind: "camera" };
  const reason: CaptureFallbackReason = input.permission.canAskAgain
    ? "permission_denied"
    : "permission_blocked";
  return { kind: "mock", reason, note: FALLBACK_NOTE[reason] };
}
