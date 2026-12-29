import { sameExportSelection, type ExportSelection } from "./exportSelection";

/**
 * One in-memory export lease per navigation provider, rather than per screen
 * mount. Invalidated requests retain the single-flight lock until the request/
 * OS delivery settles. Invalidating a lease never claims to abort the server
 * request or cancel an already-started OS share or clipboard operation.
 */
export interface ExportLease {
  readonly selection: ExportSelection;
}

export function createExportRequestCoordinator() {
  let pending: { lease: ExportLease; valid: boolean } | null = null;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  return {
    busy: () => pending !== null,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    begin(selection: ExportSelection): ExportLease | null {
      if (pending) return null;
      const lease = Object.freeze({ selection });
      pending = { lease, valid: true };
      notify();
      return lease;
    },
    isCurrent(lease: ExportLease, selection: ExportSelection | null): boolean {
      if (pending?.lease !== lease || !pending.valid) return false;
      if (!sameExportSelection(lease.selection, selection)) {
        pending.valid = false; // Once invalid, returning to the old item cannot revive it.
        return false;
      }
      return true;
    },
    invalidate(lease?: ExportLease): void {
      if (pending && (!lease || pending.lease === lease)) pending.valid = false;
    },
    finish(lease: ExportLease): void {
      if (pending?.lease !== lease) return;
      pending = null;
      notify();
    },
  };
}
export type ExportRequestCoordinator = ReturnType<typeof createExportRequestCoordinator>;
