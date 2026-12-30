/**
 * Browser fixture UI, NOT mounted by the app. Only a dedicated synthetic test
 * export may supply the injected client. This never reads seller drafts or real
 * personal inputs. The shared recommendation engine sees server-read owned IDs only.
 */
import React, { useEffect, useRef, useState } from "react";
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { recommendOutfits } from "../../src/style/engine";
import type { OutfitContext, StyleProfile, WardrobeItem } from "../../src/style/types";
import type { createWardrobeFixtureClient, FixtureDeletion, FixtureItemMutation,
  FixtureExport, FixtureProfile, FixtureResult } from "./client";

type FixtureClient = ReturnType<typeof createWardrobeFixtureClient>;
type ListResult = Awaited<ReturnType<FixtureClient["listWardrobe"]>>;
type ProfileResult = Awaited<ReturnType<FixtureClient["getProfile"]>>;
type Snapshot = { wardrobe: Extract<ListResult, { ok: true }>["value"];
  profile: Extract<ProfileResult, { ok: true }>["value"] };
type Item = Snapshot["wardrobe"]["items"][number];
type ItemInput = Omit<WardrobeItem, "id">;
type Receipt = FixtureItemMutation | FixtureDeletion | FixtureProfile;
function sameItem(a: Item, b: Item): boolean {
  return a.id === b.id && a.revision === b.revision &&
    JSON.stringify(itemInput(a)) === JSON.stringify(itemInput(b));
}
function sameProfile(a: FixtureProfile, b: FixtureProfile): boolean {
  if (a.profileRevision !== b.profileRevision) return false;
  if (a.profile === null || b.profile === null) return a.profile === b.profile;
  return a.profile.budgetCad === b.profile.budgetCad &&
    JSON.stringify(a.profile.preferredColors) === JSON.stringify(b.profile.preferredColors) &&
    JSON.stringify(a.profile.preferredStyles) === JSON.stringify(b.profile.preferredStyles) &&
    JSON.stringify(a.profile.avoidColors) === JSON.stringify(b.profile.avoidColors);
}
function receiptMatches(snapshot: Snapshot, receipt: Receipt, tombstones: FixtureExport["tombstones"]): boolean {
  if ("profileRevision" in receipt) return sameProfile(snapshot.profile, receipt);
  if (receipt.wardrobeRevision !== snapshot.wardrobe.wardrobeRevision) return false;
  if ("deleted" in receipt) return !snapshot.wardrobe.items.some((item) => item.id === receipt.deleted.id)
    && tombstones.some((entry) => entry.id === receipt.deleted.id && entry.revision === receipt.deleted.revision);
  return snapshot.wardrobe.items.some((item) => sameItem(item, receipt.item));
}
const context: OutfitContext = {
  occasion: "Dinner", activity: "Walking", dressCode: "Casual", temperatureC: 18, precipitation: "none",
};
const sampleItems: readonly ItemInput[] = [
  { name: "Fixture cream top", category: "top", color: "cream", warmth: 1, styles: ["classic", "casual"], occasions: ["dinner"], available: true },
  { name: "Fixture navy trousers", category: "bottom", color: "navy", warmth: 1, styles: ["classic", "casual"], occasions: ["dinner"], available: true },
  { name: "Fixture black shoes", category: "shoes", color: "black", warmth: 1, styles: ["walking", "casual"], occasions: ["dinner"], available: true },
];
const sampleProfile = { preferredColors: ["cream", "navy"], preferredStyles: ["classic"], avoidColors: [], budgetCad: 100 };

function Action({ title, onPress, disabled = false }: { title: string; onPress: () => void; disabled?: boolean }): JSX.Element {
  return <Pressable accessibilityRole="button" accessibilityLabel={title} disabled={disabled}
    accessibilityState={{ disabled }} onPress={onPress}
    style={({ pressed }) => [styles.action, disabled && styles.disabled, pressed && styles.pressed]}>
    <Text style={styles.buttonText}>{title}</Text>
  </Pressable>;
}
function Section({ title, children }: { title: string; children: React.ReactNode }): JSX.Element {
  return <View style={styles.card}><Text accessibilityRole="header" style={styles.heading}>{title}</Text>{children}</View>;
}
function itemInput(item: Item): ItemInput {
  return { name: item.name, category: item.category, color: item.color, warmth: item.warmth,
    styles: [...item.styles], occasions: [...item.occasions], available: item.available };
}

export function FixtureScreen({ client, isScopeCurrent }: {
  client: FixtureClient; isScopeCurrent: () => boolean;
}): JSX.Element {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [preview, setPreview] = useState<{ id: string; revision: number; png: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("Workspace not loaded. No stored record is shown.");
  const active = useRef(false);
  const generation = useRef(0);
  const inFlight = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; generation.current += 1; inFlight.current = false; };
  }, [client]);

  function isCurrent(token: number): boolean { return active.current && token === generation.current; }
  function fail(token: number, reason: string): void {
    if (!isCurrent(token)) return;
    setSnapshot(null);
    setFeedback(`Current workspace is unavailable (${reason}). No record is shown; explicitly reload the workspace or browser. A failed readback does not prove a write did not occur.`);
  }
  async function readback(token: number, receipt?: Receipt): Promise<boolean> {
    // The server's fixture export is an object-only transactional read, not a
    // file, OS export or share action. It gives one coherent revision snapshot.
    const result = await client.exportWardrobe();
    if (!isCurrent(token)) return false;
    if (!isScopeCurrent()) { fail(token, "stale"); return false; }
    if (!result.ok) { fail(token, result.reason); return false; }
    const value = result.value;
    const next: Snapshot = {
      wardrobe: { wardrobeRevision: value.wardrobeRevision, items: value.items },
      profile: { profileRevision: value.profileRevision, profile: value.profile },
    };
    if (receipt && !receiptMatches(next, receipt, value.tombstones)) {
      fail(token, "readback changed");
      return false;
    }
    setSnapshot(next);
    return true;
  }
  async function showPreview(id: string, revision: number): Promise<void> {
    if (inFlight.current || !active.current) return;
    const token = ++generation.current;
    inFlight.current = true;
    setBusy(true);
    setPreview(null);
    try {
      if (!isScopeCurrent()) { fail(token, "stale"); return; }
      const result = await client.previewSample(id, revision);
      if (!isCurrent(token)) return;
      if (!isScopeCurrent()) { fail(token, "stale"); return; }
      if (!result.ok) { fail(token, result.reason); return; }
      setPreview(result.value);
      setFeedback("Private generated preview loaded.");
    } catch {
      fail(token, "unavailable");
    } finally {
      if (isCurrent(token)) { inFlight.current = false; setBusy(false); }
    }
  }
  async function run(action?: () => Promise<FixtureResult<Receipt>>): Promise<void> {
    if (inFlight.current || !active.current) return;
    setPreview(null);
    inFlight.current = true;
    const token = ++generation.current;
    setBusy(true);
    // Never continue to display stale owned items or old revision after a write
    // starts, an identity failure, or a readback failure.
    setSnapshot(null);
    setFeedback(action ? "Applying one explicit fixture change…" : "Reading the scoped fictional workspace…");
    try {
      if (!isScopeCurrent()) { fail(token, "stale"); return; }
      let receipt: Receipt | undefined;
      if (action) {
        const result = await action();
        if (!isCurrent(token)) return;
        if (!isScopeCurrent()) { fail(token, "stale"); return; }
        if (!result.ok) { fail(token, result.reason); return; }
        receipt = result.value;
      }
      if (await readback(token, receipt) && isCurrent(token)) {
        if (!isScopeCurrent()) { fail(token, "stale"); return; }
        setFeedback(action ? "Fixture change confirmed by fresh HTTP readback." : "Fictional workspace restored from the scoped HTTP fixture.");
      }
    } catch {
      fail(token, "unavailable");
    } finally {
      if (isCurrent(token)) {
        inFlight.current = false;
        setBusy(false);
      }
    }
  }
  const wardrobe: WardrobeItem[] = snapshot?.wardrobe.items.map((item) => ({ id: item.id, ...itemInput(item) })) ?? [];
  const profile: StyleProfile | null = snapshot?.profile.profile
    ? { ...snapshot.profile.profile, traditions: [], favoriteCreators: [] } : null;
  const looks = profile === null ? [] : recommendOutfits(wardrobe, profile, context).slice(0, 3);
  return <ScrollView style={styles.container} contentContainerStyle={styles.content}>
    <View style={styles.hero}>
      <Text style={styles.kicker}>DayAttire · DISPOSABLE HTTP FIXTURE</Text>
      <Text style={styles.heroTitle}>Fictional wardrobe workspace</Text>
      <Text style={styles.heroNote}>Isolated browser test only. Generated sample controls, no real personal records, seller import, live account, real photos, notifications, checkout or external provider. SQLite fixture storage exists only for this test run.</Text>
    </View>
    <Action title="Load current fictional workspace" disabled={busy} onPress={() => { void run(); }} />
    <Text accessibilityLiveRegion="polite" style={styles.feedback}>{feedback}</Text>
    {snapshot ? <>
      <Section title="Fictional saved profile">
        <Text style={styles.hint}>Server profile revision: {snapshot.profile.profileRevision}</Text>
        <Text style={styles.body}>{profile ? `Sample colors: ${profile.preferredColors.join(", ")} · Sample styles: ${profile.preferredStyles.join(", ")} · Example budget CAD ${profile.budgetCad.toFixed(2)}` : "No profile stored."}</Text>
        <View style={styles.row}>
          <Action title="Save generated profile" disabled={busy} onPress={() => { void run(() => client.setProfile(sampleProfile, snapshot.profile.profileRevision)); }} />
          <Action title="Clear generated profile" disabled={busy || profile === null} onPress={() => { void run(() => client.clearProfile(snapshot.profile.profileRevision)); }} />
        </View>
      </Section>
      <Section title={`${wardrobe.length} saved fixture pieces · ${wardrobe.filter((item) => item.available).length} available`}>
        <Text style={styles.hint}>Server wardrobe revision: {snapshot.wardrobe.wardrobeRevision}</Text>
        <Text style={styles.hint}>Create one generated record at a time. The server allocates item IDs; browser reload restores only records actually stored in its scoped fixture.</Text>
        <Action title="Create blue tee with private generated PNG"
          disabled={busy || wardrobe.some((owned) => owned.category === "top")}
          onPress={() => { void run(() => client.createSampleTop(snapshot.wardrobe.wardrobeRevision)); }} />
        <Text style={styles.hint}>Preview the generated image on demand. Editing or deleting the tee clears it.</Text>
        <View style={styles.row}>{sampleItems.map((item) => <Action key={item.name} title={`Create ${item.name}`}
          disabled={busy || wardrobe.some((owned) => owned.category === item.category)}
          onPress={() => { void run(() => client.createItem(item, snapshot.wardrobe.wardrobeRevision)); }} />)}</View>
        {snapshot.wardrobe.items.map((item) => <View key={item.id} style={styles.item}>
          {item.name === "Generated blue tee" && item.revision === 1 && (
            preview && preview.id === item.id && preview.revision === item.revision && isScopeCurrent()
              ? <View>
                  <Image accessibilityLabel="Generated blue tee" style={{ width: 128, height: 128 }}
                    source={{ uri: "data:image/png;base64," + preview.png }} />
                  <Action title="Hide preview" disabled={busy} onPress={() => setPreview(null)} />
                </View>
              : <Action title="Preview generated tee" disabled={busy}
                  onPress={() => { void showPreview(item.id, item.revision); }} />
          )}
          <Text style={styles.itemName}>{item.name}</Text>
          <Text style={styles.body}>{item.category} · {item.color} · {item.available ? "Available" : "Unavailable"}</Text>
          <Text style={styles.hint}>Item revision: {item.revision}</Text>
          <View style={styles.row}>
            <Action title={`${item.available ? "Mark unavailable" : "Mark available"}: ${item.name}`} disabled={busy}
              onPress={() => { void run(() => client.updateItem(item.id, { ...itemInput(item), available: !item.available }, snapshot.wardrobe.wardrobeRevision, item.revision)); }} />
            <Action title={`Edit generated color: ${item.name}`} disabled={busy}
              onPress={() => { void run(() => client.updateItem(item.id, { ...itemInput(item), color: item.color === "olive" ? "cream" : "olive" }, snapshot.wardrobe.wardrobeRevision, item.revision)); }} />
            <Action title={`Delete ${item.name}`} disabled={busy}
              onPress={() => { void run(() => client.deleteItem(item.id, snapshot.wardrobe.wardrobeRevision, item.revision)); }} />
          </View>
        </View>)}
      </Section>
      <Section title="Looks from restored owned records">
        <Text style={styles.hint}>Fixed fictional context: casual dinner · walking · entered 18°C · no precipitation. No weather, location or clock access. Metadata only; verify actual suitability.</Text>
        {!profile ? <Text style={styles.body}>Save a generated profile before previewing.</Text>
          : !looks.length ? <Text style={styles.body}>No complete matching look from saved available pieces.</Text>
          : looks.map((look, index) => <View key={look.id} style={styles.item}>
            <Text style={styles.itemName}>Restored look {index + 1}</Text>
            {look.itemIds.map((id) => {
              const item = wardrobe.find((owned) => owned.id === id);
              return item ? <Text key={id} style={styles.body}>{item.name} · {item.color}</Text> : null;
            })}
            <Text style={styles.hint}>{look.reason}</Text>
          </View>)}
      </Section>
    </> : null}
  </ScrollView>;
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#F2F1ED" },
  content: { padding: 16, gap: 12, paddingBottom: 36, maxWidth: 760, width: "100%", alignSelf: "center" },
  hero: { padding: 18, borderRadius: 16, backgroundColor: "#163C36", gap: 8 },
  kicker: { color: "#C9D8BF", fontWeight: "700", fontSize: 11, letterSpacing: 1 },
  heroTitle: { fontSize: 27, color: "#FFF9EF", lineHeight: 32, fontWeight: "700" },
  heroNote: { color: "#E2E9DD", fontSize: 13, lineHeight: 19 },
  card: { padding: 15, gap: 12, borderWidth: 1, borderColor: "#DCDDD5", backgroundColor: "#FFFFFF", borderRadius: 14 },
  heading: { color: "#193F38", fontWeight: "700", fontSize: 19, lineHeight: 24 },
  hint: { color: "#555D55", fontSize: 13, lineHeight: 19 },
  body: { color: "#21382D", fontSize: 15, lineHeight: 21 },
  row: { flexDirection: "row", flexWrap: "wrap", gap: 7 },
  action: { minHeight: 44, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, justifyContent: "center", backgroundColor: "#24584C" },
  buttonText: { color: "#FFFFFF", fontSize: 13, fontWeight: "600" },
  disabled: { opacity: 0.45 },
  pressed: { opacity: 0.8 },
  item: { borderTopWidth: 1, borderTopColor: "#DCDDD5", gap: 6, paddingTop: 12 },
  itemName: { color: "#193F38", fontWeight: "700", fontSize: 16 },
  feedback: { backgroundColor: "#E3F0E6", padding: 12, borderRadius: 8, color: "#24584C", fontSize: 13, lineHeight: 19 },
});
