/** Local navigation state only; no change to the frozen API contract. */
export type Route = "capture" | "review" | "onmodel" | "export" | "drafts" | "style";

export interface NavigationTarget {
  route: Route;
  /** Stable LOCAL draft ID, never a server ID. Null means no explicit choice. */
  exportItemId: string | null;
}

/** Re-tapping the open Export tab preserves the selection; leaving clears it. */
export function navigateTo(
  current: NavigationTarget,
  route: Route,
  itemId?: string,
): NavigationTarget {
  return {
    route,
    exportItemId:
      route === "export"
        ? itemId ?? (current.route === "export" ? current.exportItemId : null)
        : null,
  };
}
