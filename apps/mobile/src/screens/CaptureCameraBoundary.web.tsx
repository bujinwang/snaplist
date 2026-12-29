// SDK 51 evaluates a web QR scanner worker (external jsQR CDN import) on
// Expo Camera module load, even if no barcode feature is used. Explicit
// browser demo mode has no camera or provider and must not evaluate it.
// Configured live web retains the existing camera adapter, loaded only on
// that path; its SDK worker limitation still needs separate production review.
import React, { lazy, Suspense } from "react";
import { Text } from "react-native";
import { hasApi } from "../lib/env";
import type { CaptureCameraBoundaryProps, CaptureCameraPort } from "./captureCameraTypes";

const demoCamera: CaptureCameraPort = {
  cameraAvailable: false,
  permission: null,
  requestPermission: async () => undefined,
  Camera: null,
  forcedDemo: true,
};

// Metro discovers the literal module path but React invokes this import
// only when the configured live web component is first rendered.
const LiveCameraBoundary = lazy(() => import("./LiveCameraBoundary"));

export default function CaptureCameraBoundary(props: CaptureCameraBoundaryProps): JSX.Element {
  if (!hasApi) {
    // No permission prompt, physical camera, or Expo Camera side effects.
    return <>{props.children(demoCamera)}</>;
  }
  return <Suspense fallback={<Text>Checking camera…</Text>}>
    <LiveCameraBoundary {...props} />
  </Suspense>;
}
