/**
 * Explicit scratch web export entry. Normal index.ts and App.tsx never import
 * this fixture UI or transport. The local runner supplies a public view epoch;
 * absence of that epoch blocks initialization and performs no HTTP request.
 */
import React from "react";
import { registerRootComponent } from "expo";
import { Platform, Text, View } from "react-native";
import { createWardrobeFixtureClient } from "./client";
import { FixtureScreen } from "./FixtureScreen";

type TestWindow = Window & { __wardrobeFixtureEpoch?: unknown };
function epoch(): string | null {
  if (typeof window === "undefined") return null;
  const value = (window as TestWindow).__wardrobeFixtureEpoch;
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value) ? value : null;
}
const supplied = Platform.OS === "web" ? epoch() : null;
function fixtureClient(): ReturnType<typeof createWardrobeFixtureClient> | null {
  if (!supplied || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(window.location.origin)) return null;
  try {
    return createWardrobeFixtureClient({ origin: window.location.origin, epoch: supplied,
      getCurrentEpoch: epoch, fetchImpl: window.fetch.bind(window) });
  } catch { return null; }
}
const client = fixtureClient();
const isScopeCurrent = (): boolean => supplied !== null && epoch() === supplied;

function FixtureApp(): JSX.Element {
  return client ? <FixtureScreen client={client} isScopeCurrent={isScopeCurrent} />
    : <View style={{ width: "100%", flex: 1, padding: 16 }}><Text style={{ flexShrink: 1 }}>Fixture workspace unavailable. An explicit local browser test relay is required.</Text></View>;
}
registerRootComponent(FixtureApp);
