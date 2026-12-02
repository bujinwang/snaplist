/**
 * Platform delivery adapter — the real way a seller takes the CSV (E6-T4 follow-up).
 *
 * No new dependency: React Native's built-in `Share.share({ message, title })` opens the OS
 * share sheet on iOS/Android, which is the only way this app can hand a text file to Files,
 * Mail, AirDrop or a marketplace app without writing to a directory the seller cannot browse.
 * A plain clipboard write would be narrower than what a seller actually does with a CSV.
 *
 * Web has no share sheet in the RN build, so it falls back to `navigator.clipboard.writeText`
 * (guarded in `./delivery`) while the CSV stays visible on screen to select manually.
 *
 * Verification honesty: the *decision* (did the share resolve as shared, did the clipboard
 * write succeed) is covered headlessly through the `CsvDelivery` interface. The OS share sheet
 * itself is not exercised here — there is no device in this worktree.
 */

import { Platform, Share } from "react-native";

import {
  copyToClipboard,
  deliveryNotSavedMessage,
  type ClipboardLike,
  type CsvDelivery,
  type DeliveryResult,
} from "./delivery";

/** `globalThis.navigator` with only the clipboard slice this module trusts. */
function webClipboard(): ClipboardLike | null {
  const navigatorLike = (globalThis as { navigator?: { clipboard?: ClipboardLike } })
    .navigator;
  return navigatorLike?.clipboard ?? null;
}

export function createCsvDelivery(): CsvDelivery {
  return {
    async deliver({ csv, title }): Promise<DeliveryResult> {
      if (Platform.OS === "web") {
        return copyToClipboard(csv, webClipboard());
      }

      try {
        const result = await Share.share({ message: csv, title });
        if (result.action === Share.sharedAction) {
          return { status: "delivered" };
        }
        // `dismissedAction` is iOS-only; Android reports sharedAction once a target is picked.
        return { status: "cancelled", message: deliveryNotSavedMessage("cancelled") };
      } catch {
        return { status: "failed", message: deliveryNotSavedMessage("failed") };
      }
    },
  };
}
