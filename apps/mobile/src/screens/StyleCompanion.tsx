/**
 * Local-only wardrobe design review. Synthetic samples and typed test data are
 * kept separate from resale drafts. No live weather, identity, calendar, photo,
 * product, payment, or shopping integration; all edits are memory-only.
 */
import React, { useMemo, useRef, useState } from "react";
import {
  Platform, Pressable, ScrollView, StyleSheet, Text, TextInput, View,
} from "react-native";
import { recommendOutfits, recommendShoppingGaps } from "../style/engine";
import type { Category, Outfit, OutfitContext, ShoppingGap, StyleProfile, WardrobeItem } from "../style/types";
import { recordWear, summarizeWear, type WearCost, type WearRecord } from "../style/wearInsights";
import {
  acknowledgeShoppingReview, defaultShoppingAlertPreference, evaluateDueShoppingReview,
  evaluateShoppingCadence, optInShoppingCadence, type ShoppingAcknowledgementOutcome,
  type ShoppingAlertPreference, type ShoppingCadence,
} from "../style/shoppingCadence";

const CATEGORIES: ReadonlyArray<Category> = ["top", "bottom", "dress", "outerwear", "shoes", "bag", "accessory"];
const CATEGORY_LABEL: Record<Category, string> = {
  top: "Top", bottom: "Bottom", dress: "Dress", outerwear: "Outerwear",
  shoes: "Shoes", bag: "Bag", accessory: "Accessory",
};
const WARMTH_LABEL = ["0 · light", "1 · mild", "2 · warm", "3 · insulated"] as const;
const TABS = ["Today", "My Wardrobe", "My Style", "Shop Smarter"] as const;
type StyleTab = typeof TABS[number];
type ContextInput = Omit<OutfitContext, "temperatureC"> & { temperature: string };
type ItemInput = Omit<WardrobeItem, "id" | "styles" | "occasions"> & {
  styles: string; occasions: string; cost: string;
};
type ProfileInput = Record<Exclude<keyof StyleProfile, "budgetCad">, string> & { budget: string };

const BLANK_CONTEXT: ContextInput = {
  occasion: "Everyday", activity: "Walking", dressCode: "Casual", temperature: "18", precipitation: "none",
};
const BLANK_PROFILE: ProfileInput = {
  preferredColors: "", preferredStyles: "", avoidColors: "", traditions: "", favoriteCreators: "", budget: "100",
};
const BLANK_ITEM: ItemInput = {
  name: "", category: "top", color: "", warmth: 1, styles: "", occasions: "", available: true, cost: "",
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
/** Blank means no known cost. A typed acquisition cost must be CAD, not a market quote. */
function parseCost(value: string): number | null | undefined {
  const text = value.trim();
  if (!text) return undefined;
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return null;
  return parseNumber(text, 0, 100000);
}
function itemToInput(item: WardrobeItem, costs: readonly WearCost[]): ItemInput {
  const cost = costs.find((entry) => entry.itemId === item.id)?.costCad;
  return { ...item, styles: item.styles.join(", "), occasions: item.occasions.join(", "),
    cost: cost === undefined ? "" : cost.toFixed(2) };
}
const COLOR_SWATCHES: Record<string, string> = {
  cream: "#F2E8CC", white: "#FFFFFF", navy: "#25354E", black: "#252525",
  charcoal: "#535457", tan: "#BE9668", olive: "#687244", red: "#AF373A",
  blue: "#4576B4", green: "#427A58", pink: "#DB90B1", brown: "#795239",
  gray: "#909296", grey: "#909296", burgundy: "#713645", beige: "#DCC5A4",
};
function Swatch({ color }: { color: string }): JSX.Element | null {
  const value = Object.prototype.hasOwnProperty.call(COLOR_SWATCHES, color.trim().toLowerCase())
    ? COLOR_SWATCHES[color.trim().toLowerCase()] : undefined;
  return value ? <View accessible={false} style={[styles.swatch, { backgroundColor: value }]} /> : null;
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
  const nextId = useRef(1);
  const [chosenId, setChosenId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState("");
  const [history, setHistory] = useState<WearRecord[]>([]);
  const [wearDay, setWearDay] = useState("");
  const [fromDay, setFromDay] = useState("");
  const [toDay, setToDay] = useState("");
  const [costs, setCosts] = useState<WearCost[]>([]);
  const [cadenceChoice, setCadenceChoice] = useState<ShoppingCadence>("off");
  const [firstReviewOn, setFirstReviewOn] = useState("");
  const [reviewAsOf, setReviewAsOf] = useState("");
  const [schedule, setSchedule] = useState<ShoppingAlertPreference>(defaultShoppingAlertPreference);
  // Synchronous ref fencing prevents an old event closure from consuming a
  // different schedule, date or changed wardrobe/profile/context review.
  const reviewGeneration = useRef(0);
  const renderedReviewGeneration = reviewGeneration.current;
  const wearGeneration = useRef(0);
  const renderedWearGeneration = wearGeneration.current;

  const context = useMemo(() => parseContext(contextInput), [contextInput]);
  const profile = useMemo(() => parseProfile(profileInput), [profileInput]);
  const enteredTemperature = parseNumber(contextInput.temperature, -1000, 1000);
  const extreme = enteredTemperature !== null && (enteredTemperature < -25 || enteredTemperature > 40);
  const ready = context !== null && profile !== null;
  const itemCost = parseCost(itemInput.cost);
  const wearSummary = useMemo(() => summarizeWear(wardrobe, history, { fromDay, toDay }, costs),
    [wardrobe, history, fromDay, toDay, costs]);
  const cadence = useMemo(() => evaluateShoppingCadence(schedule, reviewAsOf), [schedule, reviewAsOf]);
  const dueReview = useMemo(() => context && profile
    ? evaluateDueShoppingReview(schedule, reviewAsOf, wardrobe, profile, context) : null,
    [schedule, reviewAsOf, wardrobe, profile, context]);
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

  function invalidateReview(): void { reviewGeneration.current += 1; }
  function invalidateWear(): void { wearGeneration.current += 1; }
  function invalidateStyleInputs(): void { invalidateReview(); invalidateWear(); }
  function reset(sample: boolean): void {
    invalidateStyleInputs();
    setSampleMode(sample);
    setWardrobe(sample ? fictionalWardrobe() : []);
    setContext({ ...(sample ? SAMPLE_CONTEXT : BLANK_CONTEXT) });
    setProfile({ ...(sample ? SAMPLE_PROFILE : BLANK_PROFILE) });
    setItem({ ...BLANK_ITEM });
    setEditingId(null);
    nextId.current = 1;
    setChosenId(null);
    setHistory([]);
    setWearDay("");
    setFromDay("");
    setToDay("");
    setCosts([]);
    setCadenceChoice("off");
    setFirstReviewOn("");
    setReviewAsOf("");
    setSchedule(defaultShoppingAlertPreference());
    setFeedback(sample ? "Loaded a fictional example. Nothing was imported." : "Started a blank test closet.");
    setTab("Today");
  }
  function changeContext<K extends keyof ContextInput>(key: K, value: ContextInput[K]): void {
    invalidateStyleInputs();
    setContext((old) => ({ ...old, [key]: value }));
    setChosenId(null);
    setFeedback("");
  }
  function changeProfile<K extends keyof ProfileInput>(key: K, value: ProfileInput[K]): void {
    invalidateStyleInputs();
    setProfile((old) => ({ ...old, [key]: value }));
    setChosenId(null);
    setFeedback("");
  }
  function changeItem<K extends keyof ItemInput>(key: K, value: ItemInput[K]): void {
    setItem((old) => ({ ...old, [key]: value }));
  }
  function saveItem(): void {
    const name = itemInput.name.trim(), color = itemInput.color.trim().toLowerCase();
    if (!name || !color || itemCost === null) return;
    if (editingId === null && wardrobe.length >= 100) {
      setFeedback("Test closet limited to 100 manual entries for this offline review.");
      return;
    }
    const id = editingId ?? `test-${nextId.current++}`;
    invalidateStyleInputs();
    const item: WardrobeItem = {
      id, name, color, category: itemInput.category, warmth: itemInput.warmth,
      styles: tags(itemInput.styles), occasions: tags(itemInput.occasions), available: itemInput.available,
    };
    setWardrobe((old) => editingId === null ? [...old, item] : old.map((entry) => entry.id === id ? item : entry));
    setCosts((old) => {
      const rest = old.filter((entry) => entry.itemId !== id);
      return itemCost === undefined ? rest : [...rest, { itemId: id, costCad: itemCost }];
    });
    setItem({ ...BLANK_ITEM });
    setEditingId(null);
    setChosenId(null);
    setFeedback(`${name} saved in this temporary test closet.`);
  }
  function editItem(item: WardrobeItem): void {
    setEditingId(item.id);
    setItem(itemToInput(item, costs));
    setFeedback(`Editing ${item.name}. Use Save item below.`);
  }
  function availability(item: WardrobeItem): void {
    invalidateStyleInputs();
    setWardrobe((old) => old.map((entry) => entry.id === item.id ? { ...entry, available: !entry.available } : entry));
    if (editingId === item.id) setItem((old) => ({ ...old, available: !item.available }));
    setChosenId(null);
    setFeedback(`${item.name} marked ${item.available ? "in laundry / unavailable" : "available"}.`);
  }
  function deleteItem(item: WardrobeItem): void {
    invalidateStyleInputs();
    setCosts((old) => old.filter((entry) => entry.itemId !== item.id));
    setWardrobe((old) => old.filter((entry) => entry.id !== item.id));
    if (editingId === item.id) {
      setEditingId(null);
      setItem({ ...BLANK_ITEM });
    }
    setChosenId(null);
    setFeedback(`${item.name} removed from the temporary closet. Recorded history stays in this session.`);
  }
  function chooseLook(look: Outfit): void {
    invalidateWear();
    setChosenId(look.id);
    setFeedback("Selected for this test session only.");
  }
  function changeWearDay(value: string): void {
    invalidateWear();
    setWearDay(value);
    setFeedback("");
  }
  function logWorn(expectedGeneration: number): void {
    if (expectedGeneration !== wearGeneration.current) {
      setFeedback("This outfit or wear day changed. Nothing logged.");
      return;
    }
    if (!chosen) return;
    const result = recordWear(wardrobe, history, wearDay, chosen.itemIds);
    if (!result.ok) { setFeedback(result.reason); return; }
    invalidateWear();
    setHistory(result.history);
    setFeedback("Logged a fictional wear for this session only.");
  }
  function changeReviewDate(value: string): void {
    invalidateReview();
    setReviewAsOf(value);
    setFeedback("");
  }
  function changeCadenceChoice(value: ShoppingCadence): void {
    invalidateReview();
    setCadenceChoice(value);
    setFeedback("");
  }
  function changeFirstReviewOn(value: string): void {
    invalidateReview();
    setFirstReviewOn(value);
    setFeedback("");
  }
  function applySchedule(expectedGeneration: number): void {
    if (expectedGeneration !== reviewGeneration.current) {
      setFeedback("Review inputs changed. No cadence applied.");
      return;
    }
    if (cadenceChoice === "off") {
      if (schedule.cadence !== "off") {
        invalidateReview();
        setSchedule(defaultShoppingAlertPreference());
      }
      setFeedback("Foreground shopping review is off. No alerts were activated.");
      return;
    }
    if (schedule.cadence === cadenceChoice && schedule.firstReviewOn === firstReviewOn) {
      setFeedback("Existing cadence retained, including any review acknowledgement.");
      return;
    }
    const next = optInShoppingCadence(cadenceChoice, firstReviewOn);
    if (next === null) { setFeedback("Enter a valid first review day (YYYY-MM-DD)."); return; }
    invalidateReview();
    setSchedule(next);
    setFeedback("Foreground review cadence saved for this temporary session only.");
  }
  function acknowledgeReview(expectedGeneration: number, expectedDueOn: string, decision: ShoppingAcknowledgementOutcome): void {
    if (expectedGeneration !== reviewGeneration.current) {
      setFeedback("This review changed. Nothing acknowledged; review the latest inputs.");
      return;
    }
    if (!dueReview || (dueReview.status !== "ready" && dueReview.status !== "no_recommendation")
        || dueReview.dueOn !== expectedDueOn) {
      setFeedback("This review is not current. Nothing acknowledged.");
      return;
    }
    const result = acknowledgeShoppingReview(schedule, reviewAsOf, expectedDueOn, decision);
    if (result.status !== "acknowledged") {
      setFeedback("This review is not current. Nothing acknowledged.");
      return;
    }
    invalidateReview();
    setSchedule(result.preference);
    setFeedback(`Exact review period ${expectedDueOn} ${decision} for this session only.`);
  }
  function gapCard(gap: ShoppingGap, key: string): JSX.Element {
    return <Section key={key} title={CATEGORY_LABEL[gap.category]}>
      <Text style={styles.body}>{gap.reason}</Text>
      <Text style={styles.hint}>Review ceiling: CAD {gap.budgetCad.toFixed(2)}</Text>
      <Text style={styles.label}>Owned wardrobe candidates (verify pairing)</Text>
      {gap.compatibleItemIds.length ? gap.compatibleItemIds.map((id) => (
        <Text key={id} style={styles.body}>{itemById.get(id)?.name ?? "Unavailable item"}</Text>
      )) : <Text style={styles.hint}>No verified pairing in this closet.</Text>}
    </Section>;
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
        <Text style={styles.hint}>Color swatches are approximate labels, not garment photos.</Text>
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
                <View style={styles.swatchRow}><Swatch color={item.color} />
                  <Text style={styles.lookName}>{item.name} · {item.color}</Text></View>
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
          <Text style={styles.hint}>Explicitly enter the calendar day worn. No system clock or actual wear is inferred.</Text>
          <Field label="Wear day (YYYY-MM-DD)" value={wearDay} change={changeWearDay} placeholder="2026-01-08" maxLength={10} />
          <Action title="Log fictional wear" onPress={() => logWorn(renderedWearGeneration)} subtle />
        </Section> : null}
        {history.length ? <Section title="This session’s test wear history">
          {history.map((record) => <View key={record.day} style={styles.field}>
            <Text style={styles.label}>{record.day}</Text>
            <Text style={styles.body}>{record.items.map((item) => item.name).join(" + ")}</Text>
          </View>)}
          <Action title="Open wear insights" onPress={() => setTab("My Wardrobe")} subtle />
        </Section> : null}
      </> : null}

      {tab === "My Wardrobe" ? <>
        <Section title={`${wardrobe.length} pieces · ${wardrobe.filter((item) => item.available).length} available`}>
          <Text style={styles.hint}>Manually catalog fictional owned clothes, shoes, bags and accessories. Apparel is separate from resale inventory.</Text>
          {wardrobe.length === 0 ? <Text style={styles.body}>Your test closet is empty. Add a piece below or load the sample.</Text> : wardrobe.map((item) => (
            <View key={item.id} style={styles.wardrobeItem}>
              <View style={styles.spaceRow}>
                <View style={styles.swatchRow}><Swatch color={item.color} /><Text style={styles.itemTitle}>{item.name}</Text></View>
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
          <Field label="Optional acquisition cost (CAD)" value={itemInput.cost} change={(v) => changeItem("cost", v)} placeholder="Unknown if blank" number maxLength={9} />
          <Text style={styles.hint}>Enter only a known test acquisition cost; never a guessed retail price.</Text>
          {itemCost === null ? <Text style={styles.warning}>Cost must be CAD 0–100,000 with at most two decimal places, or blank.</Text> : null}
          <View style={styles.row}>
            <Action title={itemInput.available ? "Available" : "Unavailable"} selected={itemInput.available}
              label="Item availability" onPress={() => changeItem("available", !itemInput.available)} />
            <Action title="Save item" disabled={!itemInput.name.trim() || !itemInput.color.trim() || itemCost === null} onPress={saveItem} />
            {editingId !== null ? <Action title="Cancel edit" subtle onPress={() => { setEditingId(null); setItem({ ...BLANK_ITEM }); }} /> : null}
          </View>
        </Section>
        <Section title="Wear insights · recorded only">
          <Text style={styles.hint}>Choose an inclusive test date range. This counts explicit item/day logs, not actual wear frequency. An unlogged item is not evidence of non-use.</Text>
          <Field label="From day (YYYY-MM-DD)" value={fromDay} change={setFromDay} placeholder="2026-01-01" maxLength={10} />
          <Field label="To day (YYYY-MM-DD)" value={toDay} change={setToDay} placeholder="2026-01-31" maxLength={10} />
          {wearSummary ? <>
            <Text style={styles.body}>{wearSummary.loggedDays} logged days · {wearSummary.totalRecordedItemWears} recorded item wears</Text>
            <Text style={styles.body}>{wearSummary.unloggedCurrentItemIds.length} current items without a recorded wear in this range</Text>
            <Text style={styles.hint}>Cost per recorded wear uses typed acquisition cost divided by logged wears in the selected range; unknown costs stay unknown.</Text>
            {wearSummary.items.map((item) => <View key={item.itemId} style={styles.wardrobeItem}>
              <Text style={styles.itemTitle}>{item.name}{item.currentlyOwned ? "" : " · no longer in closet"}</Text>
              <Text style={styles.hint}>{item.recordedWears} recorded wears{item.lastRecordedDay ? ` · last record ${item.lastRecordedDay}` : " · no record in range"}</Text>
              <Text style={styles.hint}>{item.costPerRecordedWearCad !== null
                ? `Cost per recorded wear: CAD ${item.costPerRecordedWearCad.toFixed(2)}`
                : "Cost per recorded wear: Unknown"}</Text>
            </View>)}
          </> : <Text style={styles.hint}>Enter two valid dates in order to see the recorded range.</Text>}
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
        <Text style={styles.heading}>On-demand gap review</Text>
        <Text style={styles.hint}>Independent of the optional foreground cadence below.</Text>
        {!ready || gaps.length === 0 ? <Section title={extreme ? "Extreme conditions not supported" : ready ? "No supported gaps" : "Context incomplete"}>
          <Text style={styles.hint}>{extreme
            ? "No purchase guidance for these conditions. Verify actual protective clothing and weather."
            : ready ? "No justified gap was found with your current inputs." : "Enter today’s context and profile budget first."}</Text>
        </Section> : gaps.map((gap, index) => gapCard(gap, `immediate-${gap.category}-${index}`))}
        <Section title="Optional foreground shopping review">
          <Text style={styles.hint}>Opt in to a manual weekly or monthly review. Dates are supplied by you; no actual notifications, timer, location access, purchases or background work.</Text>
          <Text style={styles.body}>Active review cadence: {schedule.cadence}</Text>
          <ChoiceGroup label="Review cadence" values={["off", "weekly", "monthly"] as const} value={cadenceChoice}
            onChange={changeCadenceChoice} format={(choice) => choice} />
          {cadenceChoice !== "off" ? <Field label="First review day (YYYY-MM-DD)" value={firstReviewOn}
            change={changeFirstReviewOn} placeholder="2026-01-01" maxLength={10} /> : null}
          <Action title="Apply review cadence" onPress={() => applySchedule(renderedReviewGeneration)} />
          <Field label="Review as-of day (YYYY-MM-DD)" value={reviewAsOf} change={changeReviewDate}
            placeholder="2026-01-08" maxLength={10} />
          {cadence.status === "disabled" ? <Text style={styles.hint}>Review is off. No periodic review is shown.</Text>
            : cadence.status === "invalid" ? <Text style={styles.warning}>Enter a valid as-of day, not before an acknowledged day.</Text>
            : cadence.status === "scheduled" ? <Text style={styles.body}>{cadence.nextOn
              ? `Next review: ${cadence.nextOn}` : "No further representable review date."}</Text>
            : <>
              <Text style={styles.body}>Review due: {cadence.dueOn}</Text>
              {cadence.overdue ? <Text style={styles.hint}>Missed reviews coalesce to this latest due period.</Text> : null}
              {!dueReview || (dueReview.status !== "ready" && dueReview.status !== "no_recommendation")
                ? <Text style={styles.warning}>Complete supported weather, context and budget first. No due recommendation or acknowledgement.</Text>
                : <>
                  {dueReview.status === "ready" ? <Text style={styles.hint}>Current category gaps for this due review; not products or alerts.</Text>
                    : <Text style={styles.hint}>No validated gap or budget for this due review. This is not proof of a complete wardrobe.</Text>}
                  <View style={styles.row}>
                    <Action title="Mark due review reviewed"
                      onPress={() => acknowledgeReview(renderedReviewGeneration, dueReview.dueOn, "reviewed")} />
                    <Action title="Dismiss due review"
                      onPress={() => acknowledgeReview(renderedReviewGeneration, dueReview.dueOn, "dismissed")} subtle />
                  </View>
                </>}
            </>}
        </Section>
        {dueReview?.status === "ready" ? <>
          <Text style={styles.heading}>Due-period category gaps · {dueReview.dueOn}</Text>
          {dueReview.gaps.map((gap, index) => gapCard(gap, `due-${dueReview.dueOn}-${gap.category}-${index}`))}
        </> : null}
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
  lookName: { color: "#20392F", fontSize: 15, fontWeight: "600", flexShrink: 1 },
  swatchRow: { flexDirection: "row", alignItems: "center", gap: 7, flexShrink: 1 },
  swatch: { width: 18, height: 18, borderRadius: 5, borderWidth: 1, borderColor: "#ABB5A8" },
});
