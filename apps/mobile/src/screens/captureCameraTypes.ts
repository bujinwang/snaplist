import type { CameraView } from "expo-camera";
import type { ReactNode } from "react";
import type { CameraPermissionSnapshot } from "../lib/captureFallback";

/** Camera runtime port; these type-only imports never execute Expo Camera. */
export interface CaptureCameraPort {
  cameraAvailable: boolean | null;
  permission: CameraPermissionSnapshot | null;
  requestPermission: () => Promise<unknown>;
  Camera: typeof CameraView | null;
  /** Explicit web demo mode, not a real device availability/permission result. */
  forcedDemo: boolean;
}

export interface CaptureCameraBoundaryProps {
  children: (camera: CaptureCameraPort) => ReactNode;
}
