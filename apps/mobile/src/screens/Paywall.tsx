/**
 * Pro paywall card (E6-T4), reused for the `upload_4th`, `on_model` and
 * `export_limit` triggers.
 *
 * Hard rules honoured here:
 * - The paywall states the plan AND the limit in the seller's own words; it never
 *   claims a feature the API would 402 on. (For v1, Pro = 400 items/month.)
 * - `paywall_variant` is SERVER-ASSIGNED and sticky in prod, served by
 *   `GET /v1/paywall/variant` (E8-T4). In live mode (`API_BASE` set) the variant is
 *   read from that route with the normal auth header, and `paywall_impression` carries
 *   the server's value. There is no server in mock mode, so we derive a *deterministic*
 *   variant from a hash of the subject and document that honestly — the mock hash is
 *   NOT the assignment the server makes.
 * - Emits `paywall_impression` exactly once on show, with the trigger + variant.
 *
 * What a failed live read does (and does not do)
 * ----------------------------------------------
 * The read is one attempt, fired when the card is shown. If it fails, the card still
 * renders and Upgrade still works — the paywall must never be blocked by analytics.
 * What we do NOT do is invent a variant for the event: `paywall_impression` is skipped
 * for that show, because an impression attributed to a variant the server did not assign
 * corrupts the A/B comparison the event exists for (ADR-005 §2). A missing impression
 * undercounts honestly; a wrong one lies. The value passed to `onUpgrade` falls back to
 * the same deterministic hash used in mock mode, and that is inert in live mode because
 * `subscription_started` is written server-side from the Stripe webhook, never by this
 * client (`DraftsProvider.upgradeToPro` only emits it when `hasApi` is false).
 */

import React, { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

import { useAuth } from "../auth/AuthProvider";
import { hashString } from "../lib/mockData";
import { hasApi } from "../lib/env";
import { api } from "../lib/api";
import { readPaywallVariant } from "../lib/exportFlow";
import { PaywallTrigger, PaywallVariant, track } from "../lib/analytics";

interface PaywallCardProps {
  trigger: PaywallTrigger;
  planOffered?: "starter" | "pro";
  onUpgrade: (variant: PaywallVariant) => void;
  onDismiss?: () => void;
}

const COPY: Record<PaywallTrigger, { title: string; body: string }> = {
  upload_4th: {
    title: "You've shot your 3 free items",
    body: "SnapList Pro gives you 400 items a month — shoot your whole rack, not just a sample. Upgrade to keep capturing.",
  },
  on_model: {
    title: "On-model is a Pro feature",
    body: "SnapList Pro (400 items/month) puts this item on a model so buyers can see the fit. Upgrade to try it.",
  },
  export_limit: {
    title: "You've hit your free export limit",
    body: "SnapList Pro (400 items/month) lets you export your whole closet to every marketplace. Upgrade to keep exporting.",
  },
};

export function PaywallCard(props: PaywallCardProps): JSX.Element {
  const { trigger, planOffered = "pro", onUpgrade, onDismiss } = props;
  const auth = useAuth();

  // Mock-mode variant: deterministic from the subject. Documented as mock-only; in live
  // mode it is used only for the (inert) `onUpgrade` argument when the server read fails.
  const mockVariant: PaywallVariant = useMemo<PaywallVariant>(() => {
    const variants: readonly PaywallVariant[] = ["a", "b", "c"];
    const v = variants[hashString(auth.subject) % variants.length];
    return v ?? "a";
  }, [auth.subject]);

  // Live mode: the server's sticky variant, once it has been read.
  const [serverVariant, setServerVariant] = useState<PaywallVariant | null>(null);
  const emittedRef = useRef(false);

  useEffect(() => {
    // Mock mode: no server, so the deterministic hash is the documented variant.
    if (!hasApi) {
      if (!emittedRef.current) {
        emittedRef.current = true;
        track("paywall_impression", {
          paywall_variant: mockVariant,
          trigger,
          plan_offered: planOffered,
        });
      }
      return;
    }

    // Live mode: the impression is emitted only after the server answers, and only with
    // the server's variant. A failed or malformed read emits nothing for this show.
    let active = true;
    void (async () => {
      const read = await readPaywallVariant(api);
      // A failed or malformed read renders the card but emits no impression (header comment).
      if (!read.ok) return;
      if (active) setServerVariant(read.variant);
      if (!emittedRef.current) {
        emittedRef.current = true;
        track("paywall_impression", {
          paywall_variant: read.variant,
          trigger,
          plan_offered: planOffered,
        });
      }
    })();
    return () => {
      active = false;
    };
    // One read per mount (one impression per show).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // What Upgrade carries. Live mode uses the server value when known; until then (and on a
  // failed read) the documented mock hash stands in. Inert in live mode: the client never
  // writes `subscription_started` there.
  const variant: PaywallVariant = serverVariant ?? mockVariant;

  const copy = COPY[trigger];

  return (
    <View style={styles.card}>
      <Text style={styles.kicker}>Snaplist Pro</Text>
      <Text style={styles.title}>{copy.title}</Text>
      <Text style={styles.body}>{copy.body}</Text>
      <Text style={styles.plan}>
        Pro · 400 items/month · $49/mo
      </Text>
      <Pressable
        style={({ pressed }) => [styles.upgrade, pressed && styles.pressed]}
        onPress={() => onUpgrade(variant)}
      >
        <Text style={styles.upgradeText}>Upgrade to Pro</Text>
      </Pressable>
      {onDismiss ? (
        <Pressable style={styles.dismiss} onPress={onDismiss}>
          <Text style={styles.dismissText}>Maybe later</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    backgroundColor: "#151515",
    borderRadius: 16,
    padding: 24,
    margin: 16,
  },
  kicker: {
    color: "#FFD479",
    fontSize: 12,
    fontWeight: "700",
    letterSpacing: 1,
    textTransform: "uppercase",
  },
  title: {
    color: "#FFFFFF",
    fontSize: 20,
    fontWeight: "700",
    marginTop: 8,
  },
  body: {
    color: "#E6E6E6",
    fontSize: 14,
    lineHeight: 20,
    marginTop: 8,
  },
  plan: {
    color: "#BDBDBD",
    fontSize: 13,
    marginTop: 12,
  },
  upgrade: {
    backgroundColor: "#FFD479",
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: "center",
    marginTop: 16,
  },
  pressed: {
    opacity: 0.85,
  },
  upgradeText: {
    color: "#151515",
    fontSize: 15,
    fontWeight: "700",
  },
  dismiss: {
    alignItems: "center",
    marginTop: 10,
  },
  dismissText: {
    color: "#9A9A9A",
    fontSize: 13,
  },
});
