/** Source guards for this disconnected review surface, not a substitute for browser/device tests. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const app = source("App.tsx");
const route = source("src/navigation/routeState.ts");
const nav = source("src/navigation/NavContext.tsx");
const style = source("src/screens/StyleCompanion.tsx");

test("the local Style route is opt-in, with the existing seller default and routes retained", () => {
  assert.match(nav, /route: props\.initial \?\? "capture"/);
  for (const name of ["capture", "review", "onmodel", "export", "drafts", "style"]) {
    assert.match(route, new RegExp(`"${name}"`));
    assert.match(app, new RegExp(`case "${name}":`));
  }
  assert.match(app, /ROUTES\.filter\(\(item\) => item\.route !== "style" \|\| canUseLocalStyle\(auth\)\)/);
  assert.match(app, /case "style":\s*return canUseLocalStyle\(auth\) \? <StyleCompanionScreen key=\{auth\.subject\} \/> : <CaptureScreen \/>/);
});

test("all configured or partially configured environments and identified subjects fail the Style UI gate", () => {
  const guard = app.slice(app.indexOf("function canUseLocalStyle"), app.indexOf("function Header"));
  for (const requirement of [
    "!hasApi", "!hasSupabase", "!config.supabaseUrl", "!config.supabaseAnonKey",
    "!config.checkoutSuccessUrl", "!config.checkoutCancelUrl", "auth.ready", "auth.isAnon", "auth.userId !== null",
  ]) assert.ok(guard.includes(requirement), requirement);
});

test("manual test wardrobe does not implicitly import seller drafts or call external services", () => {
  assert.match(style, /useState<WardrobeItem\[\]>\(\[\]\)/);
  assert.match(style, /Load fictional sample/);
  assert.match(style, /Start blank test/);
  assert.match(style, /Use fictional details only/);
  assert.match(style, /session-only/);
  assert.doesNotMatch(style, /useDrafts|useAuth|expo-camera|expo-location|expo-calendar|fetch\s*\(|http:\/\/|https:\/\//);
  assert.match(style, /recommendOutfits\(wardrobe, profile, context\)/);
  assert.match(style, /recommendShoppingGaps\(wardrobe, profile, context\)/);
  assert.match(style, /We won't invent an item to complete a look/);
  assert.match(style, /not catalog products or live prices/);
});

test("unsupported weather is explicit and shopping candidates do not claim verified pairings", () => {
  assert.match(style, /parseNumber\(value\.temperature, -25, 40\)/);
  assert.match(style, /Extreme conditions not supported/);
  assert.match(style, /Verify actual protective clothing and weather/);
  assert.match(style, /Owned wardrobe candidates \(verify pairing\)/);
  assert.doesNotMatch(style, /Works with these owned pieces/);
});

test("web choice buttons expose pressed state alongside native selection", () => {
  assert.match(style, /Platform\.OS === "web" && selected !== undefined \? \{ "aria-pressed": selected \}/);
  assert.match(style, /accessibilityState=\{\{ disabled: !!disabled/);
});

test("wear logs use explicit days and the selected IDs, guarded against stale input events", () => {
  assert.match(style, /recordWear\(wardrobe, history, wearDay, chosen\.itemIds\)/);
  assert.match(style, /expectedGeneration !== wearGeneration\.current/);
  assert.match(style, /summarizeWear\(wardrobe, history, \{ fromDay, toDay \}, costs\)/);
  assert.match(style, /not actual wear frequency/);
  assert.match(style, /An unlogged item is not evidence of non-use/);
  assert.match(style, /Cost per recorded wear: Unknown/);
  assert.doesNotMatch(style, /Date\.now\(|new Date\(|setInterval\(|setTimeout\(/);
});

test("foreground cadence is explicitly applied, due-only, and accepts only the rendered generation and occurrence", () => {
  assert.match(style, /useState<ShoppingAlertPreference>\(defaultShoppingAlertPreference\)/);
  assert.match(style, /evaluateDueShoppingReview\(schedule, reviewAsOf, wardrobe, profile, context\)/);
  assert.match(style, /expectedGeneration !== reviewGeneration\.current/);
  assert.match(style, /dueReview\.dueOn !== expectedDueOn/);
  assert.match(style, /acknowledgeShoppingReview\(schedule, reviewAsOf, expectedDueOn, decision\)/);
  assert.match(style, /schedule\.cadence === cadenceChoice && schedule\.firstReviewOn === firstReviewOn/);
  assert.match(style, /invalidateStyleInputs\(\);/);
  assert.match(style, /On-demand gap review/);
  assert.match(style, /no actual notifications/);
  assert.doesNotMatch(style, /Notifications|requestPermissionsAsync|setInterval\(/);
});

test("travel is manually dated and rewear is explicit; results reflect the active wardrobe", () => {
  assert.match(style, /useState<TravelEvent\[\]>\(\[\]\)/);
  assert.match(style, /const \[allowRewear, setAllowRewear\] = useState\(false\)/);
  assert.match(style, /planTravelOutfits\(wardrobe, profile, travelEvents, \{ allowRewear \}\)/);
  assert.match(style, /validManualDay\(travelDay\)/);
  assert.match(style, /setTravelEvents\(\[\]\)/);
  assert.match(style, /No itinerary, forecast, calendar, clock or booking is accessed/);
  assert.match(style, /not a complete packing checklist/);
});

test("discover uses explicit session-only references, resets the library and retains original context/profile", () => {
  assert.match(style, /useState<StyleReference\[\]>\(\[\]\)/);
  assert.match(style, /createStyleReference\(/);
  assert.match(style, /upsertStyleReference\(references, draft\)/);
  assert.match(style, /previewStyleReference\(selectedReference, wardrobe, profile, context\)/);
  assert.match(style, /setReferences\(\[\]\)/);
  assert.match(style, /no identity, public fashion facts, endorsement or media are inferred/);
  assert.match(style, /Color swatches are approximate labels, not garment photos/);
});

test("fictional catalog remains explicit sample-only and recomputes gaps without mutating wardrobe", () => {
  assert.match(style, /const \[catalogEnabled, setCatalogEnabled\] = useState\(false\)/);
  assert.match(style, /sampleMode && catalogEnabled && context && profile/);
  assert.match(style, /previewCatalogMatches\(fictionalCatalog\(\), catalogCriteria\(catalogInput\), catalogAsOf, wardrobe, profile, context\)/);
  assert.match(style, /setCatalogEnabled\(false\)/);
  assert.match(style, /No mock offers are matched against manual closets/);
  assert.match(style, /Cannot be added to a look or purchased here/);
  assert.match(style, /not a verified price or stock/);
});
