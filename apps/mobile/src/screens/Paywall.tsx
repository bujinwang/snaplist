import React, { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";

import { useAuth } from "../auth/AuthProvider";
import { hashString } from "../lib/mockData";
import * as WebBrowser from "expo-web-browser";
import { useDrafts } from "../offline/DraftsProvider";
import { uuidv4 } from "../lib/uuid";
import { config, hasApi } from "../lib/env";
import { api } from "../lib/api";
import { readPaywallVariant } from "../lib/exportFlow";
import { PaywallTrigger, PaywallVariant, track } from "../lib/analytics";
import { paywallCopy, type QuotaInfo } from "../lib/quota";

interface PaywallCardProps {
  trigger: PaywallTrigger;
  planOffered?: "starter" | "pro";
  /** The caller's own plan/limit, from the 402 details or `GET /v1/usage`. */
  quota?: QuotaInfo | null;
  onUpgrade: (variant: PaywallVariant) => void;
  onDismiss?: () => void;
}

export function PaywallCard(props: PaywallCardProps): JSX.Element {
  const { trigger, planOffered = "pro", quota = null, onUpgrade, onDismiss } = props;
  const auth = useAuth();

  // Mock mode assigns its demo variant from the local subject.
  const mockVariant: PaywallVariant = useMemo<PaywallVariant>(() => {
    const variants: readonly PaywallVariant[] = ["a", "b", "c"];
    const v = variants[hashString(auth.subject) % variants.length];
    return v ?? "a";
  }, [auth.subject]);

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
      if (!active || !read.ok) return;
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

  const { refreshUsage } = useDrafts();
  const checkoutEnabled = Boolean(config.checkoutSuccessUrl && config.checkoutCancelUrl);
  const copy = paywallCopy(trigger, quota, hasApi, checkoutEnabled);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const inFlight = useRef(false);
  const attempt = useRef<{ subject: string; plan: string; key: string } | null>(null);

  async function upgrade() {
    if (!hasApi) {
      onUpgrade(mockVariant);
      return;
    }
    if (inFlight.current || !checkoutEnabled) return;
    inFlight.current = true;
    setBusy(true);
    setMessage("");
    try {
      const usage = await api.getUsage();
      if (usage.plan !== "free") {
        refreshUsage();
        setMessage("You already have a paid subscription.");
        return;
      }
      if (attempt.current?.subject !== auth.subject || attempt.current.plan !== planOffered) {
        attempt.current = { subject: auth.subject, plan: planOffered, key: uuidv4() };
      }
      const session = await api.createCheckout({
        plan: planOffered,
        success_url: config.checkoutSuccessUrl,
        cancel_url: config.checkoutCancelUrl,
      }, attempt.current.key);
      const url = new URL(session.checkout_url);
      if (url.protocol !== "https:" || !url.hostname) throw new Error("Invalid checkout URL");
      if (Platform.OS === "web") {
        window.location.assign(session.checkout_url);
      } else {
        await WebBrowser.openBrowserAsync(session.checkout_url);
        refreshUsage();
        setMessage("Your plan updates after payment is confirmed.");
      }
    } catch {
      setMessage("Checkout could not open. Please try again.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <View style={styles.card}>
      <Text style={styles.kicker}>SnapList {planOffered === "pro" ? "Pro" : "Starter"}</Text>
      <Text style={styles.title}>{copy.title}</Text>
      <Text style={styles.body}>{copy.body}</Text>
      {!hasApi && <Text style={styles.body}>Demo limit only. No payment or subscription is created.</Text>}
      {copy.planLine ? <Text style={styles.plan}>{copy.planLine}</Text> : null}
      <Pressable
        style={({ pressed }) => [
          styles.upgrade,
          !copy.upgradeEnabled && styles.upgradeDisabled,
          pressed && copy.upgradeEnabled && styles.pressed,
        ]}
        disabled={busy || !copy.upgradeEnabled}
        accessibilityState={{ disabled: busy || !copy.upgradeEnabled }}
        onPress={() => void upgrade()}
      >
        <Text style={styles.upgradeText}>{busy ? "Opening checkout…" : hasApi && checkoutEnabled ? "Continue to checkout" : copy.upgradeLabel}</Text>
      </Pressable>
      {message ? <Text accessibilityLiveRegion="polite" style={styles.body}>{message}</Text> : null}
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
  upgradeDisabled: {
    backgroundColor: "#BDBDBD",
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
