/** At most one mobile page action bar floats. Busy work keeps its bar until it settles. */
export function createDirtyActionCoordinator() {
  const entries = new Map<string, { busy: boolean; order: number }>();
  const listeners = new Set<() => void>();
  let order = 0;
  let snapshot = { activeId: null as string | null, count: 0 };
  const publish = () => {
    const sorted = [...entries].sort(
      (a, b) => Number(b[1].busy) - Number(a[1].busy) || b[1].order - a[1].order
    );
    const activeId = sorted[0]?.[0] ?? null;
    if (activeId === snapshot.activeId && entries.size === snapshot.count) return;
    snapshot = { activeId, count: entries.size };
    listeners.forEach((listener) => listener());
  };
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => snapshot,
    busyCount: () => [...entries.values()].filter((entry) => entry.busy).length,
    update(id: string, busy: boolean) {
      const old = entries.get(id);
      entries.set(id, { busy, order: old?.order ?? ++order });
      publish();
    },
    activate(id: string) {
      const entry = entries.get(id);
      if (entry) {
        entry.order = ++order;
        publish();
      }
    },
    remove(id: string) {
      entries.delete(id);
      publish();
    },
  };
}
