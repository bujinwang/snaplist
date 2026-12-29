/**
 * Tiny navigation context so any screen can switch the top-level route without
 * prop-drilling through <App>. E6-T1 owned the router; we extend it with the
 * onmodel / export / drafts routes added in T4/T5.
 */

import React, { createContext, useCallback, useContext, useRef, useState } from "react";
import { createExportRequestCoordinator, type ExportRequestCoordinator } from "../lib/exportRequest";
import { navigateTo, type NavigationTarget, type Route } from "./routeState";

export type { Route } from "./routeState";

interface NavState extends NavigationTarget {
  navigate: (r: Route, itemId?: string) => void;
  exportRequests: ExportRequestCoordinator;
  getCurrentTarget: () => NavigationTarget;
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
  const targetRef = useRef(target);
  const [exportRequests] = useState(createExportRequestCoordinator);
  const navigate = useCallback((r: Route, itemId?: string): void => {
    const current = targetRef.current;
    const next = navigateTo(current, r, itemId);
    // Invalidate synchronously, before React can unmount the Export screen.
    if (current.route === "export" &&
        (next.route !== "export" || next.exportItemId !== current.exportItemId)) {
      exportRequests.invalidate();
    }
    targetRef.current = next;
    setTarget(next);
  }, [exportRequests]);
  const getCurrentTarget = useCallback(() => targetRef.current, []);
  const value: NavState = { ...target, navigate, exportRequests, getCurrentTarget };
  return (
    <NavContext.Provider value={value}>{props.children}</NavContext.Provider>
  );
}
