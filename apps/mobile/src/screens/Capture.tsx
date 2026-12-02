/**
 * E6-T2 (single capture) + E6-T6 (batch capture).
 *
 * A quad-guide overlay frames the garment. Behind it is a REAL `expo-camera` preview when the
 * device has a camera and permission, and the styled mock preview otherwise — the screen says
 * which one is live instead of pretending (`lib/captureFallback.ts` decides, and its note is
 * rendered verbatim). The shutter calls `takePictureAsync`, persists the frame and hands its
 * URI + byte description to the draft pipeline as `source_uri` (E6-T2).
 *
 * Torch is the real `enableTorch` prop whenever the camera is live; on the mock path it stays
 * a labelled state toggle, because a torch that lights nothing would be a lie.
 *
 * Every shutter emits `upload_started` with `capture_mode` ("single" | "batch") and, for batch,
 * `batch_index` — that is emitted by the provider, at create time in live mode and at capture
 * time in mock mode, so it is not duplicated here. The 4th capture hits the free-tier wall: the
 * photo is SAVED to the draft queue (never lost) and a paywall is shown (E6-T5).
 *
 * Batch (T6): each tap enqueues one upload with its own progress; a per-item failure is a
 * first-class row — visible, with §6 copy and a Retry — and never aborts the others.
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { CameraView, useCameraPermissions } from "expo-camera";

import { useDrafts } from "../offline/DraftsProvider";
import { useNav } from "../navigation/NavContext";
import { PaywallCard } from "./Paywall";
import { failureCopy } from "../lib/failureCopy";
import {
  decideCaptureSource,
  resolveCameraAvailability,
  type CapturePlatform,
} from "../lib/captureFallback";
import { CaptureMode, DraftItem } from "../lib/types";

type CameraAvailability = boolean | null;

/** What the screen is doing with the shutter right now. */
type ShutterState = "idle" | "capturing" | "saving";

export function CaptureScreen(): JSX.Element {
  const drafts = useDrafts();
  const nav = useNav();
  const [mode, setMode] = useState<CaptureMode>("single");
  const [torch, setTorch] = useState(false);
  const [quotaItemId, setQuotaItemId] = useState<string | null>(null);
  const [shutter, setShutter] = useState<ShutterState>("idle");
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [mountError, setMountError] = useState<string | null>(null);
  const [cameraReady, setCameraReady] = useState(false);
  const [cameraAvailable, setCameraAvailable] = useState<CameraAvailability>(null);
  const [permission, requestPermission] = useCameraPermissions();
  const cameraRef = useRef<CameraView | null>(null);

  // Probe once. The result is only authoritative on web: expo-camera 15 does not implement
  // `isAvailableAsync` on iOS/Android, so there it rejects on every device — see
  // `resolveCameraAvailability`. A throw is never an unhandled rejection.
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
    return () => {
      active = false;
    };
  }, []);

  const decision = decideCaptureSource({
    cameraAvailable,
    permission: permission
      ? { granted: permission.granted, canAskAgain: permission.canAskAgain }
      : null,
    mountError,
  });
  // "Camera is the intended source" vs "the preview is actually up". The decision can say
  // `camera` while the permission answer is still in flight; nothing may be photographed then.
  const cameraChosen = decision.kind === "camera";
  const permissionGranted = permission !== null && permission.granted;
  const checking = cameraChosen && permission === null;
  const cameraLive = cameraChosen && permissionGranted && !mountError;

  // Ask once, on mount, only when a camera exists and the answer is not a hard denial.
  const askedRef = useRef(false);
  useEffect(() => {
    if (askedRef.current) return;
    if (cameraAvailable !== true) return;
    if (!permission || permission.granted) return;
    if (!permission.canAskAgain) return;
    askedRef.current = true;
    void requestPermission().catch(() => {
      // A rejected prompt leaves the fallback in place; the UI already says so.
    });
  }, [cameraAvailable, permission, requestPermission]);

  const visible = useMemo<DraftItem[]>(() => {
    return drafts.items
      .filter((it) => it.capture_mode === mode)
      .sort((a, b) => (a.batch_index ?? 0) - (b.batch_index ?? 0));
  }, [drafts.items, mode]);

  // A ref, not just the state: two taps in the same frame would both read `shutter === "idle"`
  // before React re-renders, and in batch mode that would hand two drafts the same index.
  const busyRef = useRef(false);

  const handleCapture = useCallback(async (): Promise<void> => {
    if (busyRef.current || shutter !== "idle") return;
    busyRef.current = true;
    setCaptureError(null);
    setShutter("capturing");
    // E6-T4: the shutter tap starts the client latency clock. It is taken BEFORE
    // `takePictureAsync`, so the camera's capture time is inside `prettify_latency_ms` rather
    // than silently excluded. The draft only uses it in live mode; mock mode ignores it.
    const shutterAt = new Date().toISOString();

    try {
      let cameraUri: string | undefined;

      if (cameraLive && cameraRef.current && cameraReady) {
        // Real capture. `cameraLive` already implies a granted permission, and `cameraReady`
        // means the preview fired `onCameraReady` — the docs require that before
        // `takePictureAsync`. `quality` is the camera's own compression; the API caps the body
        // at 50 MB and a phone JPEG is far below that. `imageType` only affects web (PNG by
        // default); the app wants JPEG everywhere.
        const picture = await cameraRef.current.takePictureAsync({
          quality: 0.85,
          imageType: "jpg",
          skipProcessing: false,
        });
        if (!picture || !picture.uri) {
          throw new Error("The camera did not return a photo.");
        }
        cameraUri = picture.uri;
        setShutter("saving");
      }

      // The provider persists the photo (when there is one) and only then commits the draft.
      if (mode === "single") {
        const res = await drafts.capture("single", undefined, cameraUri, shutterAt);
        if (res.quotaExceeded) setQuotaItemId(res.itemId);
      } else {
        const nextIndex = drafts.items.filter((it) => it.capture_mode === "batch").length;
        const res = await drafts.capture("batch", nextIndex, cameraUri, shutterAt);
        if (res.quotaExceeded) setQuotaItemId(res.itemId);
      }
    } catch (err) {
      // The draft was not created (or, for a real capture, the photo could not be prepared):
      // say so, keep the previous items, and never report a success that did not happen.
      setCaptureError(err instanceof Error ? err.message : String(err));
    } finally {
      busyRef.current = false;
      setShutter("idle");
    }
  }, [cameraLive, cameraReady, drafts, mode, shutter]);

  const quotaItem = quotaItemId
    ? drafts.items.find((it) => it.item_id === quotaItemId) ?? null
    : null;

  // Never says "Capture" while the state is unknown or a live camera is still warming up:
  // both would invite a tap that silently produces a demo item on a device with a camera.
  const shutterLabel = (): string => {
    if (shutter === "capturing") return "Capturing…";
    if (shutter === "saving") return "Saving photo…";
    if (checking) return "Checking camera…";
    if (cameraLive && !cameraReady) return "Starting camera…";
    if (mode === "batch") return "Capture + queue";
    return "Capture";
  };
  const shutterDisabled =
    shutter !== "idle" || checking || (cameraLive && !cameraReady);

  return (
    <View style={styles.body}>
      {/* Mode toggle */}
      <View style={styles.modeRow}>
        <ModeButton
          label="Single"
          active={mode === "single"}
          onPress={() => setMode("single")}
        />
        <ModeButton
          label="Batch"
          active={mode === "batch"}
          onPress={() => setMode("batch")}
        />
      </View>

      {/* Camera preview (real when available) + quad guide */}
      <View style={styles.camera}>
        {cameraLive ? (
          <CameraView
            ref={cameraRef}
            style={StyleSheet.absoluteFill}
            facing="back"
            enableTorch={torch}
            onCameraReady={() => setCameraReady(true)}
            onMountError={(event) => {
              // The preview died after the probe said "available" (web getUserMedia denial,
              // a simulator without a camera, a native module failure).
              setCameraReady(false);
              setMountError(event.message || "The camera could not start.");
            }}
          />
        ) : (
          <View style={styles.cameraTint} />
        )}
        <View style={styles.guide}>
          <Corner pos="tl" />
          <Corner pos="tr" />
          <Corner pos="bl" />
          <Corner pos="br" />
          <Text style={styles.shootPrompt}>Shoot the back</Text>
        </View>
      </View>

      {/* Honest source line: camera vs demo. The shutter button below reports the same state,
          so the screen cannot claim a photo while the camera is not actually up. */}
      <Text style={cameraLive ? styles.sourceLive : styles.sourceMock}>
        {cameraLive
          ? "Live camera — the shutter takes a real photo."
          : decision.kind === "mock"
            ? `Demo camera — ${decision.note}`
            : "Checking camera permission…"}
      </Text>

      {/* Torch */}
      <Pressable
        style={({ pressed }) => [styles.torch, pressed && styles.pressed]}
        onPress={() => setTorch((t) => !t)}
        disabled={!cameraLive}
      >
        <Text style={[styles.torchText, !cameraLive && styles.torchDisabled]}>
          {torch ? "Torch: ON" : "Torch: OFF"}
        </Text>
      </Pressable>
      <Text style={styles.torchNote}>
        {cameraLive
          ? "Torch is the camera's real torch (enableTorch)."
          : "Torch is a state toggle only — there is no live camera to light."}
      </Text>

      {/* Capture button */}
      <Pressable
        style={({ pressed }) => [
          styles.shutter,
          shutter !== "idle" && styles.shutterBusy,
          pressed && styles.pressed,
        ]}
        onPress={() => void handleCapture()}
        disabled={shutterDisabled}
      >
        {shutter !== "idle" || checking || (cameraLive && !cameraReady) ? (
          <ActivityIndicator size="small" color="#FFFFFF" />
        ) : null}
        <Text style={styles.shutterText}>{shutterLabel()}</Text>
      </Pressable>
      {mode === "batch" ? (
        <Text style={styles.hint}>Keep tapping — each shot queues its own upload.</Text>
      ) : null}

      {/* Capture failure (permission denied mid-flight, unreadable photo, …) */}
      {captureError ? (
        <View style={styles.errorBox}>
          <Text style={styles.errorTitle}>That capture did not happen</Text>
          <Text style={styles.errorBody}>{captureError}</Text>
        </View>
      ) : null}

      {/* Quota wall (photo already saved to drafts) */}
      {quotaItem && quotaItem.blocked_by_quota ? (
        <PaywallCard
          trigger="upload_4th"
          quota={drafts.quota}
          onUpgrade={drafts.upgradeToPro}
          onDismiss={() => setQuotaItemId(null)}
        />
      ) : null}

      {/* Capture queue / progress list */}
      <Text style={styles.sectionTitle}>
        {mode === "batch" ? `Batch queue (${visible.length})` : "Captures"}
      </Text>
      <View style={styles.list}>
        {visible.length === 0 ? (
          <Text style={styles.empty}>No captures yet. Tap Capture above.</Text>
        ) : (
          visible.map((it) => (
            <CaptureRow key={it.item_id} item={it} onReview={() => nav.navigate("review")} />
          ))
        )}
      </View>

      <View style={styles.navRow}>
        <Text style={styles.link} onPress={() => nav.navigate("review")}>
          Go to Review →
        </Text>
        <Text style={styles.link} onPress={() => nav.navigate("drafts")}>
          Drafts →
        </Text>
      </View>
    </View>
  );
}

function ModeButton(props: {
  label: string;
  active: boolean;
  onPress: () => void;
}): JSX.Element {
  return (
    <Pressable
      style={({ pressed }) => [
        styles.modeBtn,
        props.active && styles.modeBtnActive,
        pressed && styles.pressed,
      ]}
      onPress={props.onPress}
    >
      <Text style={props.active ? styles.modeBtnTextActive : styles.modeBtnText}>
        {props.label}
      </Text>
    </Pressable>
  );
}

function Corner(props: { pos: "tl" | "tr" | "bl" | "br" }): JSX.Element {
  const base: Record<string, object> = {
    tl: { top: 0, left: 0 },
    tr: { top: 0, right: 0 },
    bl: { bottom: 0, left: 0 },
    br: { bottom: 0, right: 0 },
  };
  const p = base[props.pos] ?? {};
  return <View style={[styles.corner, p]} />;
}

function CaptureRow(props: {
  item: DraftItem;
  onReview: () => void;
}): JSX.Element {
  const { item, onReview } = props;
  const drafts = useDrafts();
  const label =
    item.capture_mode === "batch" && item.batch_index !== undefined
      ? `#${item.batch_index + 1}`
      : "";
  // A demo capture is labelled as such; only a camera frame may read as a photographed item.
  const sourceNote = item.capture_source === "camera" ? "" : " (demo)";

  if (item.status === "done") {
    return (
      <View style={styles.row}>
        <Text style={styles.rowLabel}>
          {label} Ready{sourceNote}
        </Text>
        <Text style={styles.link} onPress={onReview}>
          Review →
        </Text>
      </View>
    );
  }

  if (item.status === "failed" && !item.blocked_by_quota) {
    const copy = failureCopy(item.reason_code);
    return (
      <View style={styles.rowFail}>
        {/* E6-T6 DoD: a per-item failure must say WHICH item failed. In a batch this is the
            only thing that ties the failure to the photo the seller just took; without it five
            rows read as five identical "we could not use this photo" boxes. The retry below
            retries this row, so the label is what tells the seller which shot they are fixing. */}
        {label ? <Text style={styles.failLabel}>{label}</Text> : null}
        <Text style={styles.failTitle}>{copy.title}</Text>
        <Text style={styles.failBody}>{copy.body}</Text>
        <Pressable
          style={({ pressed }) => [styles.retry, pressed && styles.pressed]}
          onPress={() => drafts.retry(item.item_id)}
        >
          <Text style={styles.retryText}>{copy.action}</Text>
        </Pressable>
      </View>
    );
  }

  if (item.blocked_by_quota) {
    return (
      <View style={styles.row}>
        <Text style={styles.rowLabel}>
          {label} Saved — free limit reached{sourceNote}
        </Text>
        <Text style={styles.muted}>Upgrade to process →</Text>
      </View>
    );
  }

  return (
    <View style={styles.row}>
      <ActivityIndicator size="small" color="#151515" />
      <Text style={styles.rowLabel}>
        {label} {item.status === "running" ? "Processing…" : "Uploading…"}
        {sourceNote}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  body: {
    flex: 1,
    padding: 16,
  },
  modeRow: {
    flexDirection: "row",
    gap: 10,
  },
  modeBtn: {
    paddingVertical: 8,
    paddingHorizontal: 18,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: "#D8D6D1",
    backgroundColor: "#FFFFFF",
  },
  modeBtnActive: {
    backgroundColor: "#151515",
    borderColor: "#151515",
  },
  modeBtnText: {
    fontSize: 14,
    color: "#151515",
  },
  modeBtnTextActive: {
    fontSize: 14,
    color: "#FFFFFF",
    fontWeight: "700",
  },
  camera: {
    marginTop: 14,
    height: 300,
    borderRadius: 14,
    backgroundColor: "#2B2B2B",
    overflow: "hidden",
    justifyContent: "center",
    alignItems: "center",
  },
  cameraTint: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: "rgba(0,0,0,0.15)",
  },
  guide: {
    width: 220,
    height: 220,
    borderWidth: 2,
    borderColor: "rgba(255,255,255,0.85)",
    borderRadius: 8,
  },
  corner: {
    position: "absolute",
    width: 22,
    height: 22,
    borderColor: "#FFD479",
    borderWidth: 3,
  },
  shootPrompt: {
    position: "absolute",
    bottom: -34,
    color: "#FFFFFF",
    fontSize: 14,
    fontWeight: "600",
  },
  sourceLive: {
    marginTop: 8,
    fontSize: 12,
    fontWeight: "600",
    color: "#1F6F43",
  },
  sourceMock: {
    marginTop: 8,
    fontSize: 12,
    color: "#8A5A00",
  },
  torch: {
    marginTop: 14,
    alignSelf: "flex-start",
    paddingVertical: 8,
    paddingHorizontal: 16,
    borderRadius: 8,
    backgroundColor: "#EDEBE6",
  },
  torchText: {
    fontSize: 14,
    fontWeight: "600",
    color: "#151515",
  },
  torchDisabled: {
    color: "#9A9A9A",
  },
  torchNote: {
    marginTop: 6,
    fontSize: 12,
    color: "#6B6B6B",
  },
  shutter: {
    marginTop: 16,
    backgroundColor: "#151515",
    borderRadius: 12,
    paddingVertical: 14,
    alignItems: "center",
    justifyContent: "center",
    flexDirection: "row",
    gap: 8,
  },
  shutterBusy: {
    backgroundColor: "#4A4A4A",
  },
  shutterText: {
    color: "#FFFFFF",
    fontSize: 16,
    fontWeight: "700",
  },
  hint: {
    marginTop: 8,
    fontSize: 12,
    color: "#6B6B6B",
  },
  errorBox: {
    marginTop: 12,
    padding: 12,
    borderRadius: 10,
    backgroundColor: "#FBE9E7",
  },
  errorTitle: {
    fontSize: 14,
    fontWeight: "700",
    color: "#B00020",
  },
  errorBody: {
    marginTop: 2,
    fontSize: 13,
    color: "#6B6B6B",
  },
  sectionTitle: {
    marginTop: 20,
    fontSize: 15,
    fontWeight: "700",
    color: "#151515",
  },
  list: {
    marginTop: 8,
  },
  empty: {
    fontSize: 13,
    color: "#6B6B6B",
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: "#E6E3DD",
  },
  rowLabel: {
    fontSize: 14,
    color: "#151515",
  },
  muted: {
    fontSize: 13,
    color: "#9A9A9A",
  },
  rowFail: {
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: "#E6E3DD",
  },
  failLabel: {
    fontSize: 12,
    fontWeight: "700",
    color: "#6B6B6B",
    marginBottom: 2,
  },
  failTitle: {
    fontSize: 14,
    fontWeight: "700",
    color: "#B00020",
  },
  failBody: {
    fontSize: 13,
    color: "#6B6B6B",
    marginTop: 2,
  },
  retry: {
    marginTop: 8,
    alignSelf: "flex-start",
    backgroundColor: "#151515",
    borderRadius: 8,
    paddingVertical: 8,
    paddingHorizontal: 14,
  },
  retryText: {
    color: "#FFFFFF",
    fontSize: 13,
    fontWeight: "600",
  },
  link: {
    fontSize: 14,
    color: "#151515",
    fontWeight: "600",
    textDecorationLine: "underline",
  },
  navRow: {
    marginTop: 16,
    flexDirection: "row",
    justifyContent: "space-between",
  },
  pressed: {
    opacity: 0.85,
  },
});
