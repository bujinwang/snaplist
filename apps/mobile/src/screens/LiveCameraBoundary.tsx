// Native graph: this is a deliberate static Expo Camera import. Configured
// live web also uses this adapter, but the web mock boundary never loads it.
import React, { useEffect, useState } from "react";
import { Platform } from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";
import { resolveCameraAvailability, type CapturePlatform } from "../lib/captureFallback";
import type { CaptureCameraBoundaryProps } from "./captureCameraTypes";

export default function LiveCameraBoundary({ children }: CaptureCameraBoundaryProps): JSX.Element {
  const [cameraAvailable, setCameraAvailable] = useState<boolean | null>(null);
  const [permission, requestPermission] = useCameraPermissions();

  // Preserve the native camera path: SDK 51's availability probe may reject
  // on native, while on web its result is authoritative.
  useEffect(() => {
    let active = true;
    void (async () => {
      let probe: boolean | null = null;
      try {
        probe = await CameraView.isAvailableAsync();
      } catch {
        probe = null;
      }
      if (active) setCameraAvailable(resolveCameraAvailability(Platform.OS as CapturePlatform, probe));
    })();
    return () => { active = false; };
  }, []);

  return <>{children({
    cameraAvailable,
    permission,
    requestPermission,
    Camera: CameraView,
    forcedDemo: false,
  })}</>;
}
