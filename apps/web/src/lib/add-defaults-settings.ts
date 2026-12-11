/** ST019 — Settings-managed Add title defaults per domain (server: /settings/add-defaults). */
export type AddDefaultsDomain = "movie" | "series";
export interface AddDefaultsSettings {
  setupId?: string | null;
  monitored?: boolean;
  monitorMode?: "all" | "future" | "missing" | "recent" | "pilot" | "firstSeason" | "lastSeason" | "none";
  seriesType?: "standard" | "daily" | "anime";
  minimumAvailability?: "announced" | "in_cinemas" | "released";
}

const MODES = ["all", "future", "missing", "recent", "pilot", "firstSeason", "lastSeason", "none"];
const TYPES = ["standard", "daily", "anime"];
const AVAILABILITY = ["announced", "in_cinemas", "released"];

function readOne(raw: unknown): AddDefaultsSettings {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const v = raw as Record<string, unknown>;
  const out: AddDefaultsSettings = {};
  if (typeof v.setupId === "string" || v.setupId === null) out.setupId = v.setupId;
  if (typeof v.monitored === "boolean") out.monitored = v.monitored;
  if (typeof v.monitorMode === "string" && MODES.includes(v.monitorMode)) out.monitorMode = v.monitorMode as NonNullable<AddDefaultsSettings["monitorMode"]>;
  if (typeof v.seriesType === "string" && TYPES.includes(v.seriesType)) out.seriesType = v.seriesType as NonNullable<AddDefaultsSettings["seriesType"]>;
  if (typeof v.minimumAvailability === "string" && AVAILABILITY.includes(v.minimumAvailability))
    out.minimumAvailability = v.minimumAvailability as NonNullable<AddDefaultsSettings["minimumAvailability"]>;
  return out;
}

export function readAddDefaultsSettings(body: unknown): Record<AddDefaultsDomain, AddDefaultsSettings> {
  const defaults = (body as { defaults?: Record<string, unknown> } | null)?.defaults ?? {};
  return { movie: readOne(defaults.movie), series: readOne(defaults.series) };
}

/** Only the fields that belong to the domain are sent; what the form shows is what gets stored. */
export function addDefaultsBodyFor(domain: AddDefaultsDomain, draft: AddDefaultsSettings): AddDefaultsSettings {
  const common = { setupId: draft.setupId ?? null, monitored: draft.monitored ?? true };
  return domain === "movie"
    ? { ...common, minimumAvailability: draft.minimumAvailability ?? "released" }
    : { ...common, monitorMode: draft.monitorMode ?? "all", seriesType: draft.seriesType ?? "standard" };
}
