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
import { previewCatalogMatches, type CatalogCriteria, type CatalogFixture } from "../style/catalogMatch";
import { createStyleReference, upsertStyleReference, removeStyleReference, previewStyleReference,
  type StyleReference, type ReferenceTrait } from "../style/inspiration";
import { planTravelOutfits, type TravelEvent } from "../style/travelPlan";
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
const TABS = ["Today", "My Wardrobe", "My Style", "Shop Smarter", "Discover", "Travel"] as const;
type StyleTab = typeof TABS[number];
type ContextInput = Omit<OutfitContext, "temperatureC"> & { temperature: string };
type ItemInput = Omit<WardrobeItem, "id" | "styles" | "occasions"> & {
  styles: string; occasions: string; cost: string;
};
type ReferenceInput = { label: string; creatorLabel: string; cultureLabel: string; traditionLabel: string;
  colors: string; styles: string; categories: Category[]; occasions: string; };
const BLANK_REFERENCE: ReferenceInput = {
  label: "", creatorLabel: "", cultureLabel: "", traditionLabel: "",
  colors: "", styles: "", categories: [], occasions: "",
};
function referenceFromInput(id: string, input: ReferenceInput): StyleReference | null {
  return createStyleReference({
    id, label: input.label.trim(),
    ...(input.creatorLabel.trim() ? { creatorLabel: input.creatorLabel.trim() } : {}),
    ...(input.cultureLabel.trim() ? { cultureLabel: input.cultureLabel.trim() } : {}),
    ...(input.traditionLabel.trim() ? { traditionLabel: input.traditionLabel.trim() } : {}),
    // Reject duplicate/oversized/placeholder trait lists in the domain instead of silently dropping them.
    colors: input.colors.split(",").map((part) => part.trim()).filter(Boolean),
    styles: input.styles.split(",").map((part) => part.trim()).filter(Boolean),
    categories: input.categories,
    occasions: input.occasions.split(",").map((part) => part.trim()).filter(Boolean),
  });
}
function referenceToInput(reference: StyleReference): ReferenceInput {
  return {
    label: reference.label, creatorLabel: reference.creatorLabel ?? "", cultureLabel: reference.cultureLabel ?? "",
    traditionLabel: reference.traditionLabel ?? "", colors: reference.colors.join(", "),
    styles: reference.styles.join(", "), categories: [...reference.categories], occasions: reference.occasions.join(", "),
  };
}
function formatTrait(trait: ReferenceTrait): string { return `${trait.kind}: ${trait.value}`; }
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
/** Deliberately fictional, dated sample records, scoped to the explicitly loaded
 * sample wardrobe IDs. Duplicate IDs and unavailable-owned metadata are test
 * controls; never expose a fake example as a real seller or stocking claim. */
function fictionalCatalog(): CatalogFixture[] {
  const coat: CatalogFixture = {
    id: "fixture-tan-layer", name: "Fictional tan rain layer",
    source: { kind: "synthetic_fixture", label: "Generated sample records", observedOn: "2027-01-01" },
    category: "outerwear", color: "tan", styles: ["waterproof", "classic"], occasions: ["casual", "dinner"],
    warmth: 2, brand: "Fictional studio A", sizes: ["m", "l"], regions: ["ca"],
    currency: "CAD", priceCents: 4999, compatibleOwnedItemIds: ["sample-knit"],
  };
  return [
    coat,
    { ...coat, id: "fixture-green-layer", name: "Fictional olive travel layer", color: "olive",
      styles: ["waterproof", "minimal"], brand: "Fictional studio B", sizes: ["s", "m"], regions: ["ca", "us"], priceCents: 6550 },
    { ...coat, id: "fixture-owned-copy", name: "Fictional owned-metadata duplicate",
      color: "navy", styles: ["waterproof", "layered"], priceCents: 100 },
    { ...coat, id: "fixture-ambiguous", name: "Fictional ambiguous duplicate A", priceCents: 200 },
    { ...coat, id: "fixture-ambiguous", name: "Fictional ambiguous duplicate B", priceCents: 200, color: "cream" },
    { ...coat, id: "fixture-stale", name: "Fictional stale layer", priceCents: 300,
      source: { ...coat.source, observedOn: "2026-11-01" } },
    { ...coat, id: "fixture-future", name: "Fictional future layer", priceCents: 300,
      source: { ...coat.source, observedOn: "2027-02-15" } },
    { ...coat, id: "fixture-shoes", name: "Fictional brown rain shoes", category: "shoes", color: "brown",
      styles: ["rain-ready", "classic"], warmth: 2, priceCents: 2995 },
  ];
}
type CatalogInput = { size: string; region: string; brands: string; requiredStyles: string; desiredStyles: string };
const BLANK_CATALOG: CatalogInput = { size: "", region: "", brands: "", requiredStyles: "", desiredStyles: "" };
function catalogCriteria(input: CatalogInput): CatalogCriteria {
  const list = (value: string) => value.split(",").map((part) => part.trim()).filter(Boolean);
  return {
    ...(input.size.trim() ? { size: input.size.trim() } : {}),
    ...(input.region.trim() ? { region: input.region.trim() } : {}),
    brands: list(input.brands), requiredStyles: list(input.requiredStyles), desiredStyles: list(input.desiredStyles),
  };
}
function exampleCad(cents: number): string { return `CAD ${(cents / 100).toFixed(2)}`; }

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
function swatchValue(color: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(COLOR_SWATCHES, color.trim().toLowerCase())
    ? COLOR_SWATCHES[color.trim().toLowerCase()] : undefined;
}
function Swatch({ color }: { color: string }): JSX.Element | null {
  const value = swatchValue(color);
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

/** Metadata-only board; neutral label is shown when no known swatch exists. */
function OutfitBoard({ look, itemById }: { look: Pick<Outfit, "itemIds">; itemById: ReadonlyMap<string, WardrobeItem> }): JSX.Element {
  return <View style={styles.board}>
    {look.itemIds.map((id) => {
      const item = itemById.get(id);
      if (!item) return null;
      const color = swatchValue(item.color);
      return <View key={id} style={styles.boardTile}>
        <View accessible={false} style={[styles.boardColor, { backgroundColor: color ?? "#F0EFE9" }]}>
          {!color ? <Text style={styles.unknownSwatch}>No swatch</Text> : null}
        </View>
        <Text style={styles.lookCategory}>{CATEGORY_LABEL[item.category]}</Text>
        <Text style={styles.lookName}>{item.name} · {item.color}</Text>
      </View>;
    })}
  </View>;
}
function LookReason({ reason }: { reason: string }): JSX.Element {
  const [expanded, setExpanded] = useState(false);
  const highlights = [
    reason.includes("includes a layer based on entered weather") ? "Layer included" : "",
    reason.includes("outerwear and shoes have explicit precipitation tags") ? "Weather tags match" : "",
    reason.includes("explicit dress-code tags match") ? "Dress-code tags match" : "",
    reason.includes("includes preferred colors") ? "Preferred color" : "",
    reason.includes("includes preferred style tags") ? "Preferred style" : "",
  ].filter(Boolean);
  const needsContextReview = reason.includes("no matching occasion tag") || reason.includes("no matching activity tag");
  return <View style={styles.field}>
    <Text style={styles.reasonLead}>From your available test wardrobe</Text>
    {highlights.length ? <Text style={styles.body}>{highlights.join(" · ")}</Text> : null}
    {needsContextReview ? <Text style={styles.warning}>Some occasion or activity tags are not matched.</Text> : null}
    <Text style={styles.hint}>Based on entered metadata only. Confirm actual comfort and suitability.</Text>
    <Action title={expanded ? "Hide matching details" : "Why this look?"} subtle selected={expanded}
      onPress={() => setExpanded((old) => !old)} />
    {expanded ? <Text style={styles.hint}>{reason}</Text> : null}
  </View>;
}
function validManualDay(day: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const year = Number(day.slice(0, 4)), month = Number(day.slice(5, 7)), date = Number(day.slice(8, 10));
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  return year >= 1 && month >= 1 && month <= 12 && date >= 1 &&
    date <= ([31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1] ?? 0);
}

export function StyleCompanionScreen(): JSX.Element {
  const [catalogEnabled, setCatalogEnabled] = useState(false);
  const [catalogAsOf, setCatalogAsOf] = useState("");
  const [catalogInput, setCatalogInput] = useState<CatalogInput>({ ...BLANK_CATALOG });
  const [references, setReferences] = useState<StyleReference[]>([]);
  const [referenceInput, setReference] = useState<ReferenceInput>({ ...BLANK_REFERENCE });
  const [referenceEditing, setReferenceEditing] = useState<string | null>(null);
  const [selectedReferenceId, setSelectedReferenceId] = useState<string | null>(null);
  const nextReferenceId = useRef(1);
  const [travelEvents, setTravelEvents] = useState<TravelEvent[]>([]);
  const [travelDay, setTravelDay] = useState("");
  const [travelInput, setTravelInput] = useState<ContextInput>({ ...BLANK_CONTEXT });
  const [allowRewear, setAllowRewear] = useState(false);
  const [travelEditing, setTravelEditing] = useState<string | null>(null);
  const nextTravelId = useRef(1);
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
  const catalogPreview = useMemo(() => sampleMode && catalogEnabled && context && profile
    ? previewCatalogMatches(fictionalCatalog(), catalogCriteria(catalogInput), catalogAsOf, wardrobe, profile, context) : null,
    [sampleMode, catalogEnabled, context, profile, catalogInput, catalogAsOf, wardrobe]);
  const referenceDraft = referenceFromInput(referenceEditing ?? "candidate", referenceInput);
  const selectedReference = references.find((entry) => entry.id === selectedReferenceId);
  const inspiration = useMemo(() => selectedReference && context && profile
    ? previewStyleReference(selectedReference, wardrobe, profile, context) : null,
    [selectedReference, wardrobe, profile, context]);
  const travelContext = parseContext(travelInput);
  const travelPlan = useMemo(() => profile && travelEvents.length
    ? planTravelOutfits(wardrobe, profile, travelEvents, { allowRewear }) : null,
    [wardrobe, profile, travelEvents, allowRewear]);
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
    setCatalogEnabled(false);
    setCatalogAsOf("");
    setCatalogInput({ ...BLANK_CATALOG });
    setReferences([]);
    setReference({ ...BLANK_REFERENCE, categories: [] });
    setReferenceEditing(null);
    setSelectedReferenceId(null);
    nextReferenceId.current = 1;
    setTravelEvents([]);
    setTravelDay("");
    setTravelInput({ ...BLANK_CONTEXT });
    setAllowRewear(false);
    setTravelEditing(null);
    nextTravelId.current = 1;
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
  function changeCatalog<K extends keyof CatalogInput>(key: K, value: CatalogInput[K]): void {
    setCatalogInput((old) => ({ ...old, [key]: value }));
    setFeedback("");
  }
  function changeReference<K extends keyof ReferenceInput>(key: K, value: ReferenceInput[K]): void {
    setReference((old) => ({ ...old, [key]: value }));
    setFeedback("");
  }
  function saveReference(): void {
    const id = referenceEditing ?? `reference-${nextReferenceId.current}`;
    const draft = referenceFromInput(id, referenceInput);
    if (!draft) return;
    const next = upsertStyleReference(references, draft);
    if (next === null) { setFeedback("Could not save this reference; check the input or library limit."); return; }
    if (!referenceEditing) nextReferenceId.current += 1;
    setReferences(next);
    setSelectedReferenceId(id);
    setReferenceEditing(null);
    setReference({ ...BLANK_REFERENCE, categories: [] });
    setFeedback("Reference saved for this temporary session only. Match uses entered traits, not names.");
  }
  function editReference(reference: StyleReference): void {
    setReferenceEditing(reference.id);
    setReference(referenceToInput(reference));
    setFeedback("Editing the reference. Save to update its match.");
  }
  function deleteReference(reference: StyleReference): void {
    const next = removeStyleReference(references, reference.id);
    if (!next) return;
    setReferences(next);
    if (selectedReferenceId === reference.id) setSelectedReferenceId(null);
    if (referenceEditing === reference.id) {
      setReferenceEditing(null);
      setReference({ ...BLANK_REFERENCE, categories: [] });
    }
    setFeedback("Reference removed; no external records exist.");
  }
  function changeTravel<K extends keyof ContextInput>(key: K, value: ContextInput[K]): void {
    setTravelInput((old) => ({ ...old, [key]: value }));
    setFeedback("");
  }
  function saveTravelEvent(): void {
    if (!travelContext || !validManualDay(travelDay)) return;
    if (!travelEditing && travelEvents.length >= 12) return;
    const event = { id: travelEditing ?? `event-${nextTravelId.current++}`, day: travelDay, context: travelContext };
    setTravelEvents((old) => travelEditing ? old.map((entry) => entry.id === event.id ? event : entry) : [...old, event]);
    setTravelEditing(null);
    setTravelDay("");
    setTravelInput({ ...BLANK_CONTEXT });
    setFeedback("Travel event saved in this temporary session.");
  }
  function editTravelEvent(event: TravelEvent): void {
    setTravelEditing(event.id);
    setTravelDay(event.day);
    setTravelInput({ ...event.context, temperature: String(event.context.temperatureC) });
    setFeedback("Editing the event. Save to update its plan.");
  }
  function removeTravelEvent(id: string): void {
    setTravelEvents((old) => old.filter((entry) => entry.id !== id));
    if (travelEditing === id) {
      setTravelEditing(null);
      setTravelDay("");
      setTravelInput({ ...BLANK_CONTEXT });
    }
    setFeedback("Travel event removed; capsule updated.");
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
          <Field label="Occasion or event" value={contextInput.occasion} change={(v) => changeContext("occasion", v)} placeholder="Dinner, work, wedding…" maxLength={80} />
          <Field label="Activity" value={contextInput.activity} change={(v) => changeContext("activity", v)} placeholder="Walking, commuting, gym…" maxLength={80} />
          <Field label="Dress code" value={contextInput.dressCode} change={(v) => changeContext("dressCode", v)} placeholder="Casual, formal…" maxLength={80} />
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
            <OutfitBoard look={look} itemById={itemById} />
            <LookReason reason={look.reason} />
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

      {tab === "Discover" ? <>
        <Section title="Your style inspiration">
          <Text style={styles.hint}>Build a small session-only library of fictional references. Choose a title and explicitly describe colors, style traits, categories or occasions. Creator, culture and tradition labels are your own notes only; no identity, public fashion facts, endorsement or media are inferred.</Text>
          {!references.length ? <Text style={styles.body}>No style references yet. Add one below.</Text>
            : references.map((reference) => <View key={reference.id} style={styles.wardrobeItem}>
              <Text style={styles.itemTitle}>{reference.label}</Text>
              <Text style={styles.hint}>{[reference.creatorLabel, reference.cultureLabel, reference.traditionLabel].filter(Boolean).join(" · ") || "No optional labels"}</Text>
              {reference.colors.length ? <View style={styles.row}>{reference.colors.map((color) => <View key={color} style={styles.swatchRow}>
                <Swatch color={color} /><Text style={styles.hint}>{color}</Text>
              </View>)}</View> : null}
              <Text style={styles.hint}>{[...reference.styles, ...reference.categories, ...reference.occasions].join(" · ")}</Text>
              <View style={styles.row}>
                <Action title="Preview reference" label={`Preview reference ${reference.id}: ${reference.label}`}
                  selected={selectedReferenceId === reference.id} onPress={() => setSelectedReferenceId(reference.id)} />
                <Action title="Edit reference" label={`Edit reference ${reference.id}: ${reference.label}`} subtle onPress={() => editReference(reference)} />
                <Action title="Remove reference" label={`Remove reference ${reference.id}: ${reference.label}`} subtle onPress={() => deleteReference(reference)} />
              </View>
            </View>)}
        </Section>
        <Section title={referenceEditing ? "Edit style reference" : "Add a style reference"}>
          <Field label="Reference title" value={referenceInput.label} change={(value) => changeReference("label", value)} maxLength={80} placeholder="Fictional weekend inspiration" />
          <Field label="Optional creator label" value={referenceInput.creatorLabel} change={(value) => changeReference("creatorLabel", value)} maxLength={80} />
          <Field label="Optional culture label" value={referenceInput.cultureLabel} change={(value) => changeReference("cultureLabel", value)} maxLength={80} />
          <Field label="Optional tradition label" value={referenceInput.traditionLabel} change={(value) => changeReference("traditionLabel", value)} maxLength={80} />
          <Field label="Reference colors (comma-separated)" value={referenceInput.colors} change={(value) => changeReference("colors", value)} maxLength={240} placeholder="cream, navy" />
          <Field label="Reference style traits (comma-separated)" value={referenceInput.styles} change={(value) => changeReference("styles", value)} maxLength={240} placeholder="classic, layered" />
          <Field label="Reference occasions (comma-separated)" value={referenceInput.occasions} change={(value) => changeReference("occasions", value)} maxLength={240} placeholder="dinner, casual" />
          <Text style={styles.label}>Reference categories (optional)</Text>
          <View style={styles.row}>{CATEGORIES.map((category) => <Action key={category}
            title={CATEGORY_LABEL[category]} label={`Reference category: ${CATEGORY_LABEL[category]}`}
            selected={referenceInput.categories.includes(category)} onPress={() => changeReference("categories",
              referenceInput.categories.includes(category) ? referenceInput.categories.filter((entry) => entry !== category) : [...referenceInput.categories, category])} />)}
          </View>
          <Text style={styles.hint}>Enter a title and at least one explicit trait. Up to 12 distinct known traits per text field, no placeholders such as “any” or “unknown”. Match uses the exact entered trait metadata, not a person's style or culture.</Text>
          {!referenceDraft && referenceInput.label.trim() ? <Text style={styles.warning}>Complete a valid title and traits before saving.</Text> : null}
          <View style={styles.row}>
            <Action title="Save reference" disabled={!referenceDraft || (!referenceEditing && references.length >= 50)} onPress={saveReference} />
            {referenceEditing ? <Action title="Cancel reference edit" subtle onPress={() => { setReferenceEditing(null); setReference({ ...BLANK_REFERENCE, categories: [] }); }} /> : null}
          </View>
        </Section>
        <Text style={styles.heading}>Match an inspiration to owned looks</Text>
        <Text style={styles.hint}>Uses the manual Today context and My Style profile, respects excluded colors and dress/weather rules, and searches bounded candidate outfits only. No celebrity lookup, imitation or shopping product.</Text>
        <Action title="Edit Today context" subtle onPress={() => setTab("Today")} />
        {!selectedReference ? <Section title="Choose a reference"><Text style={styles.hint}>Save or select a reference above to preview.</Text></Section>
          : !context || !profile ? <Section title="Context incomplete"><Text style={styles.warning}>Check supported Today weather and My Style budget. No recommendation for extreme weather; verify actual protection.</Text></Section>
          : !inspiration ? null
          : inspiration.status === "invalid" ? <Section title="Reference match unavailable"><Text style={styles.warning}>Check the entered {inspiration.reason} metadata. No outfit preview.</Text></Section>
          : inspiration.status === "unsupported" ? <Section title="Extreme conditions not supported"><Text style={styles.warning}>Verify actual protective clothing and weather.</Text></Section>
          : inspiration.status === "no_match" ? <Section title="No matching reference look">
            <Text style={styles.hint}>{inspiration.reason === "no_eligible_look" ? "No complete eligible owned look in the current context." : "No selected reference trait matched the bounded candidate looks. This is not an exhaustive closet search."}</Text>
            <Text style={styles.body}>Unmatched entered traits: {inspiration.missing.map(formatTrait).join(", ")}</Text>
          </Section>
          : <>
            <Section title={selectedReference.label}><Text style={styles.hint}>Approximate metadata overlap only. These are available owned pieces, not a verified person's look or authentic cultural guidance.</Text></Section>
            {inspiration.looks.map((entry, index) => <Section key={entry.outfit.id} title={`Reference look ${index + 1}`}>
              <OutfitBoard look={entry.outfit} itemById={itemById} />
              <Text style={styles.body}>Matched entered traits: {entry.matched.map(formatTrait).join(", ")}</Text>
              <Text style={styles.hint}>Unmatched entered traits: {entry.missing.length ? entry.missing.map(formatTrait).join(", ") : "None in this candidate"}</Text>
              <LookReason reason={entry.outfit.reason} />
            </Section>)}
          </>}
      </> : null}

      {tab === "Travel" ? <>
        <Section title="Your travel capsule">
          <Text style={styles.hint}>Plan up to 12 manually dated fictional events. No itinerary, forecast, calendar, clock or booking is accessed.</Text>
          <ChoiceGroup label="Rewear garments" values={["no", "allow"] as const}
            value={allowRewear ? "allow" : "no"} onChange={(value) => setAllowRewear(value === "allow")}
            format={(value) => value === "allow" ? "Allow reuse" : "No reuse"} />
          <Text style={styles.hint}>No reuse means every piece, including shoes and bags, is used at most once. Allowing reuse does not guarantee laundering or hygiene. This bounded suggestion may miss alternatives.</Text>
          {!travelEvents.length ? <Text style={styles.body}>No travel events yet. Add one below.</Text> :
            travelEvents.map((event) => <View key={event.id} style={styles.wardrobeItem}>
              <Text style={styles.itemTitle}>{event.day} · {event.context.occasion}</Text>
              <Text style={styles.hint}>{event.context.activity} · {event.context.dressCode} · {event.context.temperatureC}°C · {event.context.precipitation}</Text>
              <View style={styles.row}>
                <Action title="Edit event" label={`Edit travel event ${event.id}: ${event.day} · ${event.context.occasion}`} subtle onPress={() => editTravelEvent(event)} />
                <Action title="Remove event" label={`Remove travel event ${event.id}: ${event.day} · ${event.context.occasion}`} subtle onPress={() => removeTravelEvent(event.id)} />
              </View>
            </View>)}
        </Section>
        <Section title={travelEditing ? "Edit travel event" : "Add a travel event"}>
          <Field label="Travel day (YYYY-MM-DD)" value={travelDay} change={setTravelDay} maxLength={10} placeholder="2027-02-01" />
          <Field label="Travel occasion" value={travelInput.occasion} change={(value) => changeTravel("occasion", value)} maxLength={80} />
          <Field label="Travel activity" value={travelInput.activity} change={(value) => changeTravel("activity", value)} maxLength={80} />
          <Field label="Travel dress code" value={travelInput.dressCode} change={(value) => changeTravel("dressCode", value)} maxLength={80} />
          <Field label="Travel manual temperature (°C)" value={travelInput.temperature} change={(value) => changeTravel("temperature", value)} number maxLength={7} />
          <ChoiceGroup label="Travel precipitation" values={["none", "rain", "snow"] as const} value={travelInput.precipitation}
            onChange={(value) => changeTravel("precipitation", value)} format={(value) => value} />
          {!travelContext ? <Text style={styles.warning}>Enter all context fields and supported temperatures (−25 to 40°C). Extreme conditions require actual protective clothing verification.</Text> : null}
          {travelDay && !validManualDay(travelDay) ? <Text style={styles.warning}>Enter a valid calendar date.</Text> : null}
          <View style={styles.row}>
            <Action title="Save travel event" disabled={!travelContext || !validManualDay(travelDay) || (!travelEditing && travelEvents.length >= 12)} onPress={saveTravelEvent} />
            {travelEditing ? <Action title="Cancel travel edit" subtle onPress={() => { setTravelEditing(null); setTravelDay(""); setTravelInput({ ...BLANK_CONTEXT }); }} /> : null}
          </View>
        </Section>
        <Text style={styles.heading}>Suggested packing list</Text>
        {!profile ? <Text style={styles.warning}>Enter a valid profile budget first.</Text>
          : !travelPlan ? <Text style={styles.hint}>Add and save an event to see eligible test wardrobe pieces.</Text>
          : !travelPlan.ok ? <Text style={styles.warning}>{travelPlan.reason}</Text>
          : <>
            <Section title={`${travelPlan.packing.length} unique pieces · ${travelPlan.events.filter((event) => event.outfit).length} of ${travelPlan.events.length} events matched`}>
              <Text style={styles.hint}>Owned outfit pieces only, not a complete packing checklist. Not a guarantee of the smallest bag or actual suitability.</Text>
              {travelPlan.packing.map((packed) => { const item = itemById.get(packed.itemId); return item ? <View key={packed.itemId} style={styles.swatchRow}>
                <Swatch color={item.color} /><Text style={styles.body}>{CATEGORY_LABEL[packed.category]} · {item.name}</Text>
              </View> : null; })}
              {!travelPlan.packing.length ? <Text style={styles.body}>No pieces selected for these events.</Text> : null}
            </Section>
            {travelPlan.events.map((entry) => <Section key={entry.eventId} title={`${entry.day} · ${travelEvents.find((event) => event.id === entry.eventId)?.context.occasion ?? "Event"}`}>
              {entry.outfit ? <><OutfitBoard look={entry.outfit} itemById={itemById} /><LookReason reason={entry.reason} /></>
                : <><Text style={styles.warning}>No matching look selected</Text><Text style={styles.hint}>{entry.reason}</Text></>}
            </Section>)}
          </>}
      </> : null}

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
        <Section title="Fictional catalog examples">
          <Text style={styles.hint}>Separate, optional sample demonstration of how a future catalog might match current wardrobe gaps. These are entirely generated test metadata, not retailer products, prices, stock, sizes in stock or links. No checkout or purchase. Use fictional criteria only.</Text>
          {!sampleMode ? <Text style={styles.body}>Available only in the explicitly loaded fictional sample closet. No mock offers are matched against manual closets.</Text> : <>
            <Action title={catalogEnabled ? "Disable fictional catalog examples" : "Enable fictional catalog examples"}
              selected={catalogEnabled} onPress={() => {
                setCatalogEnabled((old) => !old);
                setCatalogAsOf("");
                setCatalogInput({ ...BLANK_CATALOG });
                setFeedback("");
              }} />
            {catalogEnabled ? <>
              <Text style={styles.hint}>The sample catalog uses fixed fictional observation dates. Enter a test review day (e.g. 2027-01-08); records older than 30 days or dated in the future are excluded. This is not real-time product freshness.</Text>
              <Field label="Catalog as-of day (YYYY-MM-DD)" value={catalogAsOf} change={setCatalogAsOf} placeholder="2027-01-08" maxLength={10} />
              <Field label="Optional example size" value={catalogInput.size} change={(value) => changeCatalog("size", value)} placeholder="m" maxLength={80} />
              <Field label="Optional example region" value={catalogInput.region} change={(value) => changeCatalog("region", value)} placeholder="ca" maxLength={80} />
              <Field label="Optional fictional brands (comma-separated)" value={catalogInput.brands} change={(value) => changeCatalog("brands", value)} placeholder="Fictional studio A" maxLength={240} />
              <Field label="Required example styles (comma-separated)" value={catalogInput.requiredStyles} change={(value) => changeCatalog("requiredStyles", value)} placeholder="waterproof" maxLength={240} />
              <Field label="Desired example styles (comma-separated)" value={catalogInput.desiredStyles} change={(value) => changeCatalog("desiredStyles", value)} placeholder="classic" maxLength={240} />
              <Text style={styles.hint}>Blank means no restriction. Required styles are exact filters; desired styles rank examples. The supplied size and region are fictional labels, not inferred location or fit.</Text>
              {!context || !profile ? <Text style={styles.warning}>Complete supported Today context and a valid My Style budget first. No examples for extreme weather.</Text>
                : catalogPreview?.status === "invalid" ? <Text style={styles.warning}>{catalogPreview.reason === "date" ? "Enter a valid explicit catalog as-of day." : `Invalid ${catalogPreview.reason} metadata; check the entered fields and remove duplicate or placeholder criteria.`}</Text>
                : catalogPreview?.status === "unsupported" ? <Text style={styles.warning}>Extreme conditions not supported; verify actual protective clothing and weather.</Text>
                : catalogPreview ? <>
                  <Text style={styles.body}>{catalogPreview.staleCount} old · {catalogPreview.futureCount} future-dated fictional records excluded</Text>
                  {catalogPreview.status === "no_match" ? <Text style={styles.hint}>{catalogPreview.reason === "no_validated_gap_or_budget"
                    ? "No validated current category gap or budget for catalog examples."
                    : "No eligible fictional example under the current gap, freshness, budget, duplicate and filter checks."}</Text>
                    : <>
                      <Text style={styles.body}>Combined example amount: {exampleCad(catalogPreview.totalExampleCents)} (not a cart or quote)</Text>
                      {catalogPreview.matches.map((match) => <View key={match.candidate.id} style={styles.catalogCard}>
                        <View style={styles.swatchRow}><Swatch color={match.candidate.color} /><Text style={styles.itemTitle}>{match.candidate.name}</Text></View>
                        <Text style={styles.lookCategory}>{CATEGORY_LABEL[match.gapCategory]} · {match.candidate.color}</Text>
                        <Text style={styles.reasonLead}>Example amount: {exampleCad(match.candidate.priceCents)}</Text>
                        <Text style={styles.hint}>Gap ceiling: {exampleCad(match.gapCapCents)} · not a verified price or stock</Text>
                        <Text style={styles.body}>Example brand: {match.candidate.brand}</Text>
                        <Text style={styles.hint}>Fictional observed day: {match.candidate.source.observedOn} · {match.candidate.source.label}</Text>
                        <Text style={styles.hint}>Example size labels: {match.candidate.sizes.join(", ")} · region labels: {match.candidate.regions.join(", ")}</Text>
                        <Text style={styles.hint}>Example style tags: {match.candidate.styles.join(", ")} · desired matches: {match.matchedDesiredStyles.join(", ") || "none"}</Text>
                        <Text style={styles.label}>Fixture-declared owned candidates (verify pairing)</Text>
                        {match.compatibleOwnedItemIds.map((id) => <Text key={id} style={styles.body}>{itemById.get(id)?.name ?? "Unavailable item"}</Text>)}
                        <Text style={styles.hint}>Not an owned wardrobe item. Cannot be added to a look or purchased here.</Text>
                      </View>)}
                    </>}
                </> : null}
            </> : null}
          </>}
        </Section>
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
  catalogCard: { backgroundColor: "#F5F4EE", borderRadius: 10, borderColor: "#DCDDD5", borderWidth: 1, padding: 12, gap: 6 },
  board: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  boardTile: { flexBasis: "30%", flexGrow: 1, minWidth: 88, backgroundColor: "#F5F4EE", padding: 8, borderRadius: 10, gap: 4 },
  boardColor: { height: 44, borderRadius: 7, borderWidth: 1, borderColor: "#A8B2A5", justifyContent: "center", alignItems: "center" },
  unknownSwatch: { fontSize: 11, color: "#555D55" },
  reasonLead: { fontSize: 15, fontWeight: "700", lineHeight: 20, color: "#245148" },
  lookCategory: { color: "#557067", fontSize: 10, textTransform: "uppercase", fontWeight: "700" },
  lookName: { color: "#20392F", fontSize: 15, fontWeight: "600", flexShrink: 1 },
  swatchRow: { flexDirection: "row", alignItems: "center", gap: 7, flexShrink: 1 },
  swatch: { width: 18, height: 18, borderRadius: 5, borderWidth: 1, borderColor: "#ABB5A8" },
});
