/**
 * ST114 step 1: which old apps the operator runs. This is a per-browser, per-actor reminder only:
 * the server's truth stays `optedIn` (settings applied). A broken or blocked store reads as "nothing
 * chosen yet" and never breaks the page.
 */
export const MIGRATION_APPS = ["radarr", "sonarr", "lidarr", "readarr", "prowlarr", "bazarr", "mylar"] as const;
export type MigrationApp = (typeof MIGRATION_APPS)[number];

/** One entry per ticked app: how many instances of it the operator runs (a 4K Radarr is a second one). */
export interface AppSelection {
  apps: Partial<Record<MigrationApp, { instances: number }>>;
}

export const MAX_INSTANCES = 9;
const VERSION = 1;

type Store = Pick<Storage, "getItem" | "setItem">;

export const selectionKey = (actor: string) => `mediarr.migration.apps.${actor}`;

const isApp = (value: string): value is MigrationApp => (MIGRATION_APPS as readonly string[]).includes(value);

/** Parses a stored value; anything unexpected is dropped, an unreadable value is "nothing chosen". */
export function parseSelection(raw: string | null): AppSelection | null {
  if (raw == null) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== "object" || (value as { v?: unknown }).v !== VERSION) return null;
    const apps = (value as { apps?: unknown }).apps;
    if (!apps || typeof apps !== "object" || Array.isArray(apps)) return null;
    const out: AppSelection = { apps: {} };
    for (const [app, entry] of Object.entries(apps as Record<string, unknown>)) {
      if (!isApp(app) || !entry || typeof entry !== "object") continue;
      const instances = (entry as { instances?: unknown }).instances;
      if (typeof instances !== "number" || !Number.isInteger(instances)) continue;
      out.apps[app] = { instances: Math.min(MAX_INSTANCES, Math.max(1, instances)) };
    }
    return out;
  } catch {
    return null;
  }
}

function defaultStore(): Store | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readSelection(actor: string, store: Store | null = defaultStore()): AppSelection | null {
  try {
    return store ? parseSelection(store.getItem(selectionKey(actor))) : null;
  } catch {
    return null;
  }
}

/** Saves the choice; a blocked store is ignored (the choice then lasts for this visit only). */
export function writeSelection(actor: string, selection: AppSelection, store: Store | null = defaultStore()): void {
  try {
    store?.setItem(selectionKey(actor), JSON.stringify({ v: VERSION, apps: selection.apps }));
  } catch {
    /* private mode or blocked storage */
  }
}

export function toggleApp(selection: AppSelection | null, app: MigrationApp, ticked: boolean): AppSelection {
  const apps = { ...(selection?.apps ?? {}) };
  if (ticked) apps[app] = apps[app] ?? { instances: 1 };
  else delete apps[app];
  return { apps };
}

export function setInstances(selection: AppSelection | null, app: MigrationApp, instances: number): AppSelection {
  const apps = { ...(selection?.apps ?? {}) };
  if (!Number.isFinite(instances)) return { apps };
  apps[app] = { instances: Math.min(MAX_INSTANCES, Math.max(1, Math.trunc(instances))) };
  return { apps };
}
