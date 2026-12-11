/**
 * FS048 — Add title remembers, per domain, the choices of the last successful add (version setup,
 * monitoring, series type, minimum availability) as the starting point for the next one. It is a
 * per-browser convenience: unreadable or unknown stored values are ignored, never trusted.
 */
export interface AddDefaults {
  monitored?: boolean;
  monitorMode?: string;
  seriesType?: "standard" | "daily" | "anime";
  minimumAvailability?: "announced" | "in_cinemas" | "released";
  profileId?: string;
}

const key = (domain: string) => `mediarr.add-defaults.${domain}`;
const SERIES_TYPES = ["standard", "daily", "anime"] as const;
const AVAILABILITIES = ["announced", "in_cinemas", "released"] as const;

export function parseAddDefaults(raw: string | null, monitorModes: readonly string[]): AddDefaults {
  if (!raw) return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const v = value as Record<string, unknown>;
  const out: AddDefaults = {};
  if (typeof v.monitored === "boolean") out.monitored = v.monitored;
  if (typeof v.monitorMode === "string" && monitorModes.includes(v.monitorMode))
    out.monitorMode = v.monitorMode;
  if (typeof v.seriesType === "string" && (SERIES_TYPES as readonly string[]).includes(v.seriesType))
    out.seriesType = v.seriesType as NonNullable<AddDefaults["seriesType"]>;
  if (
    typeof v.minimumAvailability === "string" &&
    (AVAILABILITIES as readonly string[]).includes(v.minimumAvailability)
  )
    out.minimumAvailability = v.minimumAvailability as NonNullable<AddDefaults["minimumAvailability"]>;
  if (typeof v.profileId === "string" && v.profileId.length > 0 && v.profileId.length <= 200)
    out.profileId = v.profileId;
  return out;
}

export function readAddDefaults(domain: string, monitorModes: readonly string[]): AddDefaults {
  try {
    return parseAddDefaults(window.localStorage.getItem(key(domain)), monitorModes);
  } catch {
    return {};
  }
}

export function writeAddDefaults(domain: string, defaults: AddDefaults): void {
  try {
    window.localStorage.setItem(key(domain), JSON.stringify(defaults));
  } catch {
    // private mode or blocked storage: the next add simply starts from the built-in defaults
  }
}

/**
 * ST019 — the Settings-managed defaults for a domain (server `addDefaults`, with `setupId` for the
 * version setup) in the same validated shape. A value configured in Settings wins over this
 * browser's memory of the last add; anything unknown is ignored.
 */
export function fromSettingsDefaults(raw: unknown, monitorModes: readonly string[]): AddDefaults {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const { setupId, ...rest } = raw as Record<string, unknown>;
  return parseAddDefaults(
    JSON.stringify({ ...rest, ...(typeof setupId === "string" ? { profileId: setupId } : {}) }),
    monitorModes
  );
}
