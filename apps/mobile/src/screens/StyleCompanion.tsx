/**
 * Local-only wardrobe design review. Synthetic samples and typed test data are
 * kept separate from resale drafts. No live weather, identity, calendar, photo,
 * product, payment, or shopping integration; all edits are memory-only.
 */
import React, { useMemo, useState } from "react";
import {
  Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View,
} from "react-native";
import { recommendOutfits, recommendShoppingGaps } from "../style/engine";
import type { Category, Outfit, OutfitContext, ShoppingGap, StyleProfile, WardrobeItem } from "../style/types";

const CATEGORIES: ReadonlyArray<Category> = ["top", "bottom", "dress", "outerwear", "shoes", "bag", "accessory"];
const CATEGORY_LABEL: Record<Category, string> = {
  top: "Top", bottom: "Bottom", dress: "Dress", outerwear: "Outerwear",
  shoes: "Shoes", bag: "Bag", accessory: "Accessory",
};
const WARMTH_LABEL = ["0 · light", "1 · mild", "2 · warm", "3 · insulated"] as const;
const TABS = ["Today", "My Wardrobe", "My Style", "Shop Smarter"] as const;
type StyleTab = typeof TABS[number];
type ContextInput = Omit<OutfitContext, "temperatureC"> & { temperature: string };
type ItemInput = Omit<WardrobeItem, "id" | "styles" | "occasions"> & { styles: string; occasions: string };
type ProfileInput = Record<Exclude<keyof StyleProfile, "budgetCad">, string> & { budget: string };

const BLANK_CONTEXT: ContextInput = {
  occasion: "Everyday", activity: "Walking", dressCode: "Casual", temperature: "18", precipitation: "none",
};
const BLANK_PROFILE: ProfileInput = {
  preferredColors: "", preferredStyles: "", avoidColors: "", traditions: "", favoriteCreators: "", budget: "100",
};
const BLANK_ITEM: ItemInput = {
  name: "", category: "top", color: "", warmth: 1, styles: "", occasions: "", available: true,
};
const SAMPLE_CONTEXT: ContextInput = {
  occasion: "Dinner", activity: "Walking", dressCode: "Casual", temperature: "8", precipitation: "rain",
};
const SAMPLE_PROFILE: ProfileInput = {
  preferredColors: "navy, cream", preferredStyles: "classic, layered",
  avoidColors: "", traditions: "", favoriteCreators: "Fictional style muse", budget: "120",
};
function example(id: string, name: string, category: Category, color: string,
  warmth: WardrobeItem["warmth"], styles: string[], occasions: string[] = ["everyday", "casual", "dinner"]): WardrobeItem {
  return { id, name, category, color, warmth, styles, occasions, available: true };
}
function fictionalWardrobe(): WardrobeItem[] {
  return [
    example("sample-knit", "Cream knit", "top", "cream", 2, ["classic", "layered"]),
    example("sample-shirt", "Navy shirt", "top", "navy", 1, ["classic", "casual"]),
    example("sample-trouser", "Charcoal trousers", "bottom", "charcoal", 2, ["classic"]),
    example("sample-jeans", "Dark blue jeans", "bottom", "navy", 2, ["casual"]),
    example("sample-jacket", "Navy rain jacket", "outerwear", "navy", 2, ["waterproof", "layered"]),
    example("sample-coat", "Olive insulated coat", "outerwear", "olive", 3, ["waterproof", "layered"]),
    example("sample-boots", "Black rain boots", "shoes", "black", 2, ["waterproof", "walking"]),
    example("sample-bag", "Tan crossbody bag", "bag", "tan", 0, ["classic"]),
    example("sample-scarf", "Cream scarf", "accessory", "cream", 2, ["layered"]),
  ];
}
function tags(value: string): string[] {
  return [...new Set(value.split(",").map((part) => part.trim().toLowerCase()).filter(Boolean))].slice(0, 16);
}
function labels(value: string): string[] {
  return [...new Set(value.split(",").map((part) => part.trim()).filter(Boolean))].slice(0, 12);
}
function parseNumber(value: string, min: number, max: number): number | null {
  if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}
function parseContext(value: ContextInput): OutfitContext | null {
  const temperatureC = parseNumber(value.temperature, -25, 40);
  if (temperatureC === null || !value.occasion.trim() || !value.activity.trim() || !value.dressCode.trim()) return null;
  return {
    occasion: value.occasion.trim(), activity: value.activity.trim(),
    dressCode: value.dressCode.trim(), temperatureC, precipitation: value.precipitation,
  };
}
function parseProfile(value: ProfileInput): StyleProfile | null {
  const budgetCad = parseNumber(value.budget, 0, 100000);
  if (budgetCad === null) return null;
  return {
    preferredColors: tags(value.preferredColors), preferredStyles: tags(value.preferredStyles),
    avoidColors: tags(value.avoidColors), traditions: labels(value.traditions),
    favoriteCreators: labels(value.favoriteCreators), budgetCad,
  };
}
function itemToInput(item: WardrobeItem): ItemInput {
  return { ...item, styles: item.styles.join(", "), occasions: item.occasions.join(", ") };
}
function Action({ title, onPress, selected, disabled, subtle = false, label }: {
  title: string; onPress: () => void; selected?: boolean; disabled?: boolean; subtle?: boolean; label?: string;
}): JSX.Element {
  // React Native Web 0.19 ignores accessibilityState.selected for buttons.
  // Expose pressed state explicitly to web AT while native keeps selected state.
  const webState = Platform.OS === "web" && selected !== undefined ? { "aria-pressed": selected } : {};
  return (
    <Pressable {...webState} accessibilityRole="button" accessibilityLabel={label ?? title}
      accessibilityState={{ disabled: !!disabled, ...(selected === undefined ? {} : { selected }) }}
      disabled={disabled} onPress={onPress}
      style={({ pressed }) => [styles.action, (subtle || selected === false) && styles.secondary,
        selected === true && styles.selected, disabled && styles.disabled, pressed && styles.pressed]}>
      <Text style={[styles.actionText, (subtle || selected === false) && styles.secondaryText, selected === true && styles.selectedText]}>{title}</Text>
    </Pressable>
  );
}
function Field({ label, value, change, placeholder, number = false, maxLength = 120 }: {
  label: string; value: string; change: (text: string) => void; placeholder?: string; number?: boolean; maxLength?: number;
}): JSX.Element {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <TextInput accessibilityLabel={label} style={styles.input} value={value} onChangeText={change}
        placeholder={placeholder} placeholderTextColor="#77716D" maxLength={maxLength}
        autoCapitalize={number ? "none" : "sentences"} keyboardType={number ? "numbers-and-punctuation" : "default"} />
    </View>
  );
}
function ChoiceGroup<T extends string | number>({ label, values, value, onChange, format }: {
  label: string; values: readonly T[]; value: T; onChange: (v: T) => void; format: (v: T) => string;
}): JSX.Element {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <View style={styles.row}>
        {values.map((entry) => (
          <Action key={String(entry)} title={format(entry)} label={`${label}: ${format(entry)}`}
            selected={value === entry} onPress={() => onChange(entry)} />
        ))}
      </View>
    </View>
  );
}
function Section({ title, children }: { title: string; children: React.ReactNode }): JSX.Element {
  return <View style={styles.card}><Text style={styles.sectionTitle}>{title}</Text>{children}</View>;
}

export function StyleCompanionScreen(): JSX.Element {
  const [tab, setTab] = useState<StyleTab>("Today");
  const [sampleMode, setSampleMode] = useState(false);
  const [wardrobe, setWardrobe] = useState<WardrobeItem[]>([]);
  const [contextInput, setContext] = useState<ContextInput>({ ...BLANK_CONTEXT });
  const [profileInput, setProfile] = useState<ProfileInput>({ ...BLANK_PROFILE });
  const [itemInput, setItem] = useState<ItemInput>({ ...BLANK_ITEM });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [nextId, setNextId] = useState(1);
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState("");
  const [history, setHistory] = useState<string[][]>([]);

  const context = useMemo(() => parseContext(contextInput), [contextInput]);
  const profile = useMemo(() => parseProfile(profileInput), [profileInput]);
  const enteredTemperature = parseNumber(contextInput.temperature, -1000, 1000);
  const extreme = enteredTemperature !== null && (enteredTemperature < -25 || enteredTemperature > 40);
  const ready = context !== null && profile !== null;
  const outfits: Outfit[] = useMemo(() => context && profile
    ? recommendOutfits(wardrobe, profile, context).slice(0, 3) : [], [wardrobe, profile, context]);
  const gaps: ShoppingGap[] = useMemo(() => context && profile
    ? recommendShoppingGaps(wardrobe, profile, context) : [], [wardrobe, profile, context]);
  const itemById = useMemo(() => new Map(wardrobe.map((item) => [item.id, item])), [wardrobe]);
  const chosen = outfits.find((look) => look.id === chosenId);
  const chosenItems = chosen?.itemIds ?? [];
  const swaps = chosen ? outfits.filter((look) =>
    look.id !== chosen.id && look.itemIds.length === chosen.itemIds.length &&
    look.itemIds.filter((id) => !chosenItems.includes(id)).length === 1) : [];
  const mode = sampleMode ? "Fictional sample closet" : "Blank/manual test closet";

  function reset(sample: boolean): void {
    setSampleMode(sample);
    setWardrobe(sample ? fictionalWardrobe() : []);
    setContext({ ...(sample ? SAMPLE_CONTEXT : BLANK_CONTEXT) });
    setProfile({ ...(sample ? SAMPLE_PROFILE : BLANK_PROFILE) });
    setItem({ ...BLANK_ITEM });
    setEditingId(null);
    setNextId(1);
    setChosenId(null);
    setHistory([]);
    setFeedback(sample ? "Loaded a fictional example. Nothing was imported." : "Started a blank test closet.");
    setTab("Today");
  }
  function changeContext<K extends keyof ContextInput>(key: K, value: ContextInput[K]): void {
    setContext((old) => ({ ...old, [key]: value }));
    setChosenId(null);
    setFeedback("");
  }
  function changeProfile<K extends keyof ProfileInput>(key: K, value: ProfileInput[K]): void {
    setProfile((old) => ({ ...old, [key]: value }));
    setChosenId(null);
    setFeedback("");
  }
  function changeItem<K extends keyof ItemInput>(key: K, value: ItemInput[K]): void {
    setItem((old) => ({ ...old, [key]: value }));
  }
  function saveItem(): void {
    const name = itemInput.name.trim(), color = itemInput.color.trim().toLowerCase();
    if (!name || !color) return;
    if (editingId === null && wardrobe.length >= 100) {
      setFeedback("Test closet limited to 100 manual entries for this offline review.");
      return;
    }
    const id = editingId ?? `test-${nextId}`;
    const item: WardrobeItem = {
      id, name, color, category: itemInput.category, warmth: itemInput.warmth,
      styles: tags(itemInput.styles), occasions: tags(itemInput.occasions), available: itemInput.available,
    };
    setWardrobe((old) => editingId === null ? [...old, item] : old.map((entry) => entry.id === id ? item : entry));
    if (editingId === null) setNextId((n) => n + 1);
    setItem({ ...BLANK_ITEM });
    setEditingId(null);
    setChosenId(null);
    setFeedback(`${name} saved in this temporary test closet.`);
  }
  function editItem(item: WardrobeItem): void {
    setEditingId(item.id);
    setItem(itemToInput(item));
    setFeedback(`Editing ${item.name}. Use Save item below.`);
  }
  function availability(item: WardrobeItem): void {
    setWardrobe((old) => old.map((entry) => entry.id === item.id ? { ...entry, available: !entry.available } : entry));
    if (editingId === item.id) setItem((old) => ({ ...old, available: !item.available }));
    setChosenId(null);
    setFeedback(`${item.name} marked ${item.available ? "in laundry / unavailable" : "available"}.`);
  }
  function deleteItem(item: WardrobeItem): void {
    setWardrobe((old) => old.filter((entry) => entry.id !== item.id));
    if (editingId === item.id) {
      setEditingId(null);
      setItem({ ...BLANK_ITEM });
    }
    setChosenId(null);
    setFeedback(`${item.name} removed from the temporary closet.`);
  }
  function chooseLook(look: Outfit): void {
    setChosenId(look.id);
    setFeedback("Selected for this test session only.");
  }
  function logWorn(): void {
    if (!chosen) return;
    const names = chosen.itemIds.flatMap((id) => itemById.get(id)?.name ?? []);
    setHistory((old) => [names, ...old].slice(0, 7));
    setFeedback("Logged a fictional wear for this session only.");
  }

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <View style={styles.hero}>
        <Text style={styles.kicker}>STYLE COMPANION · LOCAL TEST</Text>
        <Text style={styles.heroTitle}>Make more of your wardrobe.</Text>
        <Text style={styles.heroBody}>Plan a look from your closet, discover useful gaps and find what works for your day.</Text>
        <Text style={styles.modeBadge}>{mode}</Text>
        <Text style={styles.heroNote}>Use fictional details only. All edits are temporary and reset when you leave this screen. No real calendar, forecasts, photos, AI service or products are imported. Separate from seller listings.</Text>
        <View style={styles.row}>
          <Action title="Load fictional sample" onPress={() => reset(true)} subtle />
          <Action title="Start blank test" onPress={() => reset(false)} subtle />
        </View>
      </View>

      <View style={styles.tabs}>
        {TABS.map((value) => (
          <Action key={value} title={value} selected={tab === value}
            onPress={() => { setFeedback(""); setTab(value); }} />
        ))}
      </View>
      {feedback ? <Text accessibilityLiveRegion="polite" style={styles.feedback}>{feedback}</Text> : null}

      {tab === "Today" ? <>
        <Section title="Plan your day">
          <Text style={styles.hint}>Enter a test event and manually supplied weather. No location or calendar access.</Text>
          <Field label="Occasion or event" value={contextInput.occasion} change={(v) => changeContext("occasion", v)} placeholder="Dinner, work, wedding…" />
          <Field label="Activity" value={contextInput.activity} change={(v) => changeContext("activity", v)} placeholder="Walking, commuting, gym…" />
          <Field label="Dress code" value={contextInput.dressCode} change={(v) => changeContext("dressCode", v)} placeholder="Casual, formal…" />
          <Field label="Manual temperature (°C)" value={contextInput.temperature} change={(v) => changeContext("temperature", v)} number maxLength={7} />
          <ChoiceGroup label="Precipitation" values={["none", "rain", "snow"] as const} value={contextInput.precipitation}
            onChange={(v) => changeContext("precipitation", v)} format={(v) => v} />
          {!ready ? <Text style={styles.warning}>{extreme
            ? "Extreme conditions not supported by this review. Verify actual protective clothing and weather."
            : "Enter a valid occasion, activity, dress code and temperature (−25 to 40°C), and a valid budget in My Style."}</Text> : null}
        </Section>
        <Text style={styles.heading}>Looks from {sampleMode ? "the sample closet" : "your test closet"}</Text>
        {!outfits.length ? <Section title={extreme ? "Extreme conditions not supported" : "No matching look yet"}>
          <Text style={styles.hint}>{extreme
            ? "The offline metadata heuristics cannot verify protective clothing. Check actual weather and garment ratings."
            : "Add more available pieces or change your context. We won't invent an item to complete a look."}</Text>
          {!extreme ? <Action title="Open My Wardrobe" onPress={() => setTab("My Wardrobe")} /> : null}
        </Section> : outfits.map((look, index) => (
          <Section key={look.id} title={`Look ${index + 1}${chosenId === look.id ? " · Chosen" : ""}`}>
            {look.itemIds.map((id) => {
              const item = itemById.get(id);
              return item ? <View key={id} style={styles.lookLine}>
                <Text style={styles.lookCategory}>{CATEGORY_LABEL[item.category]}</Text>
                <Text style={styles.lookName}>{item.name} · {item.color}</Text>
              </View> : null;
            })}
            <Text style={styles.hint}>{look.reason}</Text>
            <Action title={chosenId === look.id ? "Chosen look" : "Choose this look"} label={`Choose look ${index + 1}`}
              selected={chosenId === look.id} onPress={() => chooseLook(look)} />
          </Section>
        ))}
        {chosen ? <Section title="Your selection">
          {swaps.length ? swaps.map((look) => {
            const old = chosen.itemIds.find((id) => !look.itemIds.includes(id));
            const replacement = look.itemIds.find((id) => !chosen.itemIds.includes(id));
            if (!old || !replacement) return null;
            return <Action key={look.id} title={`Swap ${itemById.get(old)?.name ?? "piece"} for ${itemById.get(replacement)?.name ?? "another piece"}`}
              subtle onPress={() => chooseLook(look)} />;
          }) : <Text style={styles.hint}>No single-piece swap in the compatible looks; choose another complete look above.</Text>}
          <Action title="Log fictional wear" onPress={logWorn} subtle />
        </Section> : null}
        {history.length ? <Section title="This session’s test wear history">
          {history.map((names, index) => <Text key={index} style={styles.body}>{names.join(" + ")}</Text>)}
        </Section> : null}
      </> : null}

      {tab === "My Wardrobe" ? <>
        <Section title={`${wardrobe.length} pieces · ${wardrobe.filter((item) => item.available).length} available`}>
          <Text style={styles.hint}>Manually catalog fictional owned clothes, shoes, bags and accessories. Apparel is separate from resale inventory.</Text>
          {wardrobe.length === 0 ? <Text style={styles.body}>Your test closet is empty. Add a piece below or load the sample.</Text> : wardrobe.map((item) => (
            <View key={item.id} style={styles.wardrobeItem}>
              <View style={styles.spaceRow}>
                <Text style={styles.itemTitle}>{item.name}</Text>
                <Text style={item.available ? styles.available : styles.warning}>{item.available ? "Available" : "Unavailable"}</Text>
              </View>
              <Text style={styles.hint}>{CATEGORY_LABEL[item.category]} · {item.color} · {WARMTH_LABEL[item.warmth]}</Text>
              <View style={styles.row}>
                <Action title="Edit" label={`Edit ${item.name}`} onPress={() => editItem(item)} subtle />
                <Action title={item.available ? "Laundry / unavailable" : "Mark available"}
                  label={`${item.available ? "Mark unavailable" : "Mark available"}: ${item.name}`} onPress={() => availability(item)} subtle />
                <Action title="Remove" label={`Remove ${item.name}`} onPress={() => deleteItem(item)} subtle />
              </View>
            </View>
          ))}
        </Section>
        <Section title={editingId !== null ? "Edit item" : "Add a test item"}>
          <Field label="Item name" value={itemInput.name} change={(v) => changeItem("name", v)} placeholder="e.g. Charcoal trousers" maxLength={80} />
          <ChoiceGroup label="Category" values={CATEGORIES} value={itemInput.category} onChange={(v) => changeItem("category", v)} format={(v) => CATEGORY_LABEL[v]} />
          <Field label="Item color" value={itemInput.color} change={(v) => changeItem("color", v)} placeholder="e.g. navy" maxLength={40} />
          <ChoiceGroup label="Warmth" values={[0, 1, 2, 3] as const} value={itemInput.warmth} onChange={(v) => changeItem("warmth", v)} format={(v) => WARMTH_LABEL[v]} />
          <Field label="Style / practical tags" value={itemInput.styles} change={(v) => changeItem("styles", v)} placeholder="classic, waterproof, walking" maxLength={240} />
          <Text style={styles.hint}>Use exact tags matching the occasion, activity and dress code; any or all is unrestricted. Use waterproof on weather-ready outerwear/shoes, snow-ready on winter footwear. Add tradition:your label or creator:your label only if you chose that preference.</Text>
          <Field label="Occasion tags" value={itemInput.occasions} change={(v) => changeItem("occasions", v)} placeholder="casual, work, dinner" maxLength={240} />
          <View style={styles.row}>
            <Action title={itemInput.available ? "Available" : "Unavailable"} selected={itemInput.available}
              label="Item availability" onPress={() => changeItem("available", !itemInput.available)} />
            <Action title="Save item" disabled={!itemInput.name.trim() || !itemInput.color.trim()} onPress={saveItem} />
            {editingId !== null ? <Action title="Cancel edit" subtle onPress={() => { setEditingId(null); setItem({ ...BLANK_ITEM }); }} /> : null}
          </View>
        </Section>
      </> : null}

      {tab === "My Style" ? <Section title="Style preferences">
        <Text style={styles.hint}>Optional, self-described preferences. Changes update the look suggestions in this session; no identity traits or style are inferred.</Text>
        <Field label="Preferred colors (comma-separated)" value={profileInput.preferredColors} change={(v) => changeProfile("preferredColors", v)} placeholder="navy, cream" />
        <Field label="Preferred style tags (comma-separated)" value={profileInput.preferredStyles} change={(v) => changeProfile("preferredStyles", v)} placeholder="classic, minimal, layered" />
        <Field label="Colors to avoid (comma-separated)" value={profileInput.avoidColors} change={(v) => changeProfile("avoidColors", v)} />
        <Field label="Chosen traditions / dress preferences" value={profileInput.traditions} change={(v) => changeProfile("traditions", v)} placeholder="Optional, e.g. festival clothing" maxLength={160} />
        <Field label="Favorite style creators / stars" value={profileInput.favoriteCreators} change={(v) => changeProfile("favoriteCreators", v)} placeholder="Optional, fictional reference names" maxLength={160} />
        <Text style={styles.hint}>Traditions and creator references are optional, self-entered and session-only. No lookups or culture inference. Tag owned items tradition:your label or creator:your label to match those preferences.</Text>
        <Field label="Test shopping budget (CAD)" number value={profileInput.budget} change={(v) => changeProfile("budget", v)} maxLength={9} />
        {!profile ? <Text style={styles.warning}>Enter a budget between CAD 0 and CAD 100,000.</Text> : null}
        <Action title="View today's looks" onPress={() => setTab("Today")} />
      </Section> : null}

      {tab === "Shop Smarter" ? <>
        <Section title="Find wardrobe gaps">
          <Text style={styles.hint}>These category-level ideas use the current test closet, preferences and manually entered day. They are not catalog products or live prices, and no purchases, scheduling or alerts are activated.</Text>
          {profile ? <Text style={styles.body}>Your review budget: CAD {profile.budgetCad.toFixed(2)}</Text> : <Text style={styles.warning}>Fix the manual budget in My Style.</Text>}
          <Text style={styles.hint}>Use your own clothes first. Any gap budget is only a planning estimate; review suggestions individually, not as a shopping cart.</Text>
        </Section>
        {!ready || gaps.length === 0 ? <Section title={extreme ? "Extreme conditions not supported" : ready ? "No supported gaps" : "Context incomplete"}>
          <Text style={styles.hint}>{extreme
            ? "No purchase guidance for these conditions. Verify actual protective clothing and weather."
            : ready ? "No justified gap was found with your current inputs." : "Enter today’s context and profile budget first."}</Text>
        </Section> : gaps.map((gap, index) => (
          <Section key={`${gap.category}-${index}`} title={CATEGORY_LABEL[gap.category]}>
            <Text style={styles.body}>{gap.reason}</Text>
            <Text style={styles.hint}>Review ceiling: CAD {gap.budgetCad.toFixed(2)}</Text>
            <Text style={styles.label}>Owned wardrobe candidates (verify pairing)</Text>
            {gap.compatibleItemIds.length ? gap.compatibleItemIds.map((id) => (
              <Text key={id} style={styles.body}>{itemById.get(id)?.name ?? "Unavailable item"}</Text>
            )) : <Text style={styles.hint}>No verified pairing in this closet.</Text>}
          </Section>
        ))}
        <Action title="Return to Today's looks" onPress={() => setTab("Today")} subtle />
      </> : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  content: { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 40, gap: 12, maxWidth: 760, width: "100%", alignSelf: "center" },
  hero: { padding: 18, borderRadius: 18, backgroundColor: "#163C36", gap: 9 },
  kicker: { fontSize: 11, color: "#C9D8BF", fontWeight: "700", letterSpacing: 1.2 },
  heroTitle: { color: "#FFF9EF", fontSize: 27, lineHeight: 32, fontWeight: "700" },
  heroBody: { color: "#F8F3E6", fontSize: 14, lineHeight: 20 },
  modeBadge: { color: "#FFF9EF", fontWeight: "700", fontSize: 13 },
  heroNote: { color: "#E2E9DD", fontSize: 12, lineHeight: 18 },
  tabs: { flexDirection: "row", flexWrap: "wrap", gap: 6, marginVertical: 2 },
  heading: { color: "#173D36", fontSize: 19, fontWeight: "700", marginTop: 8 },
  card: { backgroundColor: "#FFFFFF", borderColor: "#DCDDD5", borderWidth: 1, borderRadius: 14, padding: 15, gap: 12 },
  sectionTitle: { fontSize: 19, lineHeight: 24, fontWeight: "700", color: "#193F38" },
  hint: { color: "#555D55", fontSize: 13, lineHeight: 19 },
  body: { color: "#21382D", fontSize: 15, lineHeight: 21 },
  label: { fontSize: 13, fontWeight: "600", color: "#293A2E" },
  field: { gap: 6 },
  input: { minHeight: 44, paddingHorizontal: 11, paddingVertical: 10, backgroundColor: "#FBFAF7", borderColor: "#D7DBD2", borderWidth: 1, borderRadius: 8, fontSize: 15, color: "#162D23" },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 7 },
  spaceRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 },
  action: { minHeight: 44, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 9, justifyContent: "center", backgroundColor: "#24584C", borderColor: "#24584C", borderWidth: 1 },
  actionText: { color: "#FFFFFF", fontSize: 13, fontWeight: "600" },
  secondary: { backgroundColor: "#F4F4ED", borderColor: "#CCD2C5" },
  secondaryText: { color: "#245148" },
  selected: { backgroundColor: "#24584C", borderColor: "#24584C" },
  selectedText: { color: "#FFFFFF" },
  disabled: { opacity: 0.45 },
  pressed: { opacity: 0.8 },
  warning: { color: "#8C3B24", fontSize: 13, lineHeight: 19, fontWeight: "600" },
  feedback: { padding: 11, borderRadius: 8, backgroundColor: "#E3F0E6", color: "#24584C", fontSize: 13, lineHeight: 19 },
  available: { color: "#276349", fontWeight: "600", fontSize: 12 },
  wardrobeItem: { borderTopColor: "#E2E5DB", borderTopWidth: 1, paddingVertical: 10, gap: 7 },
  itemTitle: { color: "#193E36", fontSize: 15, fontWeight: "700", flexShrink: 1 },
  lookLine: { paddingVertical: 7, paddingHorizontal: 9, backgroundColor: "#F3F5ED", borderRadius: 7, gap: 3 },
  lookCategory: { color: "#557067", fontSize: 10, textTransform: "uppercase", fontWeight: "700" },
  lookName: { color: "#20392F", fontSize: 15, fontWeight: "600" },
});
