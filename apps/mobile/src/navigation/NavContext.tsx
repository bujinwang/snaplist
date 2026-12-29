/**
 * Tiny navigation context so any screen can switch the top-level route without
 * prop-drilling through <App>. E6-T1 owned the router; we extend it with the
 * onmodel / export / drafts routes added in T4/T5.
 */

import React, { createContext, useCallback, useContext, useState } from "react";
import { navigateTo, type NavigationTarget, type Route } from "./routeState";

export type { Route } from "./routeState";

interface NavState extends NavigationTarget {
  navigate: (r: Route, itemId?: string) => void;
}

const NavContext = createContext<NavState | null>(null);

export function useNav(): NavState {
  const ctx = useContext(NavContext);
  if (!ctx) throw new Error("useNav must be used within <NavProvider>");
  return ctx;
}

export function NavProvider(props: {
  children: React.ReactNode;
  initial?: Route;
}): JSX.Element {
  const [target, setTarget] = useState<NavigationTarget>({
    route: props.initial ?? "capture",
    exportItemId: null,
  });
  const navigate = useCallback((r: Route, itemId?: string): void => {
    setTarget((current) => navigateTo(current, r, itemId));
  }, []);
  const value: NavState = { ...target, navigate };
  return (
    <NavContext.Provider value={value}>{props.children}</NavContext.Provider>
  );
}
