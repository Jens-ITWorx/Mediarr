import {
  QUALITIES,
  validateQualityGroups,
  type QualityGroups,
  type CFCondition,
  type CFExpression,
  type CustomFormatSpec,
  validateCustomFormatSpec,
  normalizeArrCustomFormat,
} from "@mediarr/release-engine";

/**
 * Pure *Arr → Mediarr mapping helpers. Every unmappable element is RETURNED as an unsupported
 * note, never silently dropped (MIGRATION_STRATEGY: show preview/diff/unsupported/conflicts).
 */

// -- quality names -----------------------------------------------------------

/** Arr quality names largely match the Mediarr ladder (donor heritage); aliases cover drift. */
const QUALITY_ALIASES: Record<string, (typeof QUALITIES)[number]> = {
  "WEB 2160p": "WEBDL-2160p",
  "WEB 1080p": "WEBDL-1080p",
  "WEB 720p": "WEBDL-720p",
  "Bluray-480p": "DVD",
  "DVD-R": "DVD",
  SDTV: "SD",
  "HDTV-480p": "SD",
  Telecine: "TELESYNC",
  TELECINE: "TELESYNC",
  WORKPRINT: "CAM",
  Workprint: "CAM",
  "Raw-HD": "HDTV-1080p",
  "Bluray-1080p Remux": "Remux-1080p",
  "Bluray-2160p Remux": "Remux-2160p",
};

export function mapQualityName(arrName: string): (typeof QUALITIES)[number] | null {
  if ((QUALITIES as readonly string[]).includes(arrName))
    return arrName as (typeof QUALITIES)[number];
  return QUALITY_ALIASES[arrName] ?? null;
}

export interface MappedProfile {
  allowed: string[];
  cutoff: string | null;
  dropped: string[];
  /** ST118: allowed donor qualities that map onto a differently named Mediarr quality */
  aliased: { from: string; to: string }[];
  qualityGroups: QualityGroups | null;
  unsupported: string[];
  qualityPolicy?: NativeQualityPolicy;
}

export interface NativeQualityPolicy {
  semantics: "native-reviewed";
  donorParity: false;
  ranking: "native-default";
  defaultOrder: string[];
  unrepresentedNativeQualities: string[];
  sourceLeaves: { id: number; name: string; nativeQuality: string | null; allowed: boolean; groupId: number | null }[];
  sourceGroups: { id: number; allowed: boolean | null; qualityIds: number[] }[];
  notes: string[];
}

interface ArrQualityEntry {
  id?: number;
  quality?: { id?: number; name?: string };
  allowed?: boolean;
  items?: ArrQualityEntry[];
}

/** Arr profile items are entries {quality:{name}, allowed} or groups {items:[...], allowed}. */
export function mapProfileItems(
  items: ArrQualityEntry[],
  cutoffId: number | null,
  flatById: Map<number, string>,
  mode: "donor-order" | "native-reviewed" = "donor-order"
): MappedProfile {
  if (mode === "native-reviewed") return mapNativeProfileItems(items, cutoffId);
  if (!Array.isArray(items))
    return {
      allowed: [],
      cutoff: null,
      dropped: [],
      aliased: [],
      qualityGroups: null,
      unsupported: ["profile items are not an array"],
    };
  const allowed: string[] = [];
  const dropped: string[] = [];
  const aliased: { from: string; to: string }[] = [];
  const unsupported: string[] = [];
  const groups: QualityGroups = [];
  const seen = new Set<string>();
  const ids = new Map<number, string[]>();
  const registerId = (id: number | undefined, names: string[]) => {
    if (id === undefined) return;
    if (!Number.isInteger(id) || ids.has(id)) unsupported.push(`ambiguous quality/group id ${id}`);
    else ids.set(id, names);
  };
  const leaf = (
    entry: ArrQualityEntry,
    groupAllowed?: boolean
  ): (typeof QUALITIES)[number] | null => {
    if (!entry || typeof entry !== "object") {
      unsupported.push("malformed quality entry");
      return null;
    }
    if (entry.allowed !== undefined && typeof entry.allowed !== "boolean")
      unsupported.push("invalid quality allowed flag");
    if (entry.items) {
      unsupported.push("nested quality groups are unsupported");
      return null;
    }
    const name = entry.quality?.name;
    if (typeof name !== "string" || !name.trim()) {
      unsupported.push("quality name missing");
      return null;
    }
    if (groupAllowed !== undefined && entry.allowed !== undefined && entry.allowed !== groupAllowed)
      unsupported.push(`conflicting group/leaf allowed flags for ${name}`);
    const enabled = entry.allowed ?? groupAllowed ?? false;
    const mapped = mapQualityName(name);
    if (!mapped) {
      registerId(entry.quality?.id, []);
      if (enabled) dropped.push(name);
      return null;
    }
    if (seen.has(mapped)) unsupported.push(`duplicate normalized quality ${mapped} (${name})`);
    seen.add(mapped);
    if (enabled) allowed.push(mapped);
    if (enabled && mapped !== name) aliased.push({ from: name, to: mapped });
    registerId(entry.quality?.id, [mapped]);
    return mapped;
  };
  for (const entry of items) {
    if (
      !entry ||
      typeof entry !== "object" ||
      (entry.items !== undefined && !Array.isArray(entry.items))
    ) {
      unsupported.push("malformed quality group");
      continue;
    }
    if (entry.allowed !== undefined && typeof entry.allowed !== "boolean")
      unsupported.push("invalid group allowed flag");
    const members = entry.items
      ? entry.items
          .map((child) => leaf(child, entry.allowed))
          .filter((q): q is (typeof QUALITIES)[number] => q !== null)
      : [leaf(entry)].filter((q): q is (typeof QUALITIES)[number] => q !== null);
    if (entry.items) {
      if (!entry.items.length) unsupported.push("empty donor quality group");
      registerId(entry.id, members);
    }
    if (members.length) groups.push(members);
  }
  const cutoffNames =
    cutoffId === null
      ? []
      : (ids.get(cutoffId) ??
        (flatById.has(cutoffId)
          ? [mapQualityName(flatById.get(cutoffId)!)].filter(
              (q): q is (typeof QUALITIES)[number] => q !== null
            )
          : []));
  const cutoff = cutoffNames.find((name) => allowed.includes(name)) ?? null;
  if (!cutoff)
    unsupported.push(`cutoff ${String(cutoffId)} does not resolve to an allowed quality or group`);
  const missing = QUALITIES.filter((q) => !seen.has(q));
  if (missing.length) unsupported.push(`missing rank evidence for: ${missing.join(", ")}`);
  if (dropped.length) unsupported.push(`unsupported allowed qualities: ${dropped.join(", ")}`);
  let qualityGroups: QualityGroups | null = null;
  if (!unsupported.length) qualityGroups = validateQualityGroups(groups);
  return { allowed: [...new Set(allowed)], cutoff, dropped, aliased, qualityGroups, unsupported };
}

/** Explicit native adaptation, independent of the donor's incomplete or different rank partition. */
function mapNativeProfileItems(items: ArrQualityEntry[], cutoffId: number | null): MappedProfile {
  const result: MappedProfile = { allowed: [], cutoff: null, dropped: [], aliased: [], qualityGroups: null, unsupported: [] };
  const policy: NativeQualityPolicy = { semantics: "native-reviewed", donorParity: false, ranking: "native-default",
    defaultOrder: [...QUALITIES], unrepresentedNativeQualities: [], sourceLeaves: [], sourceGroups: [], notes: [
      "Explicit native quality adaptation, not donor parity: Mediarr's displayed default quality order replaces donor order and equal-rank groups.",
      "Native qualities absent from the source are disabled; aliases collapse only when their allowed flags and explicit group membership agree.",
    ] };
  result.qualityPolicy = policy;
  let visited = 0;
  const ids = new Map<number, string[]>(), seen = new Map<string, { allowed: boolean; groupId: number | null }>();
  const register = (id: number | undefined, names: string[]) => {
    if (!Number.isSafeInteger(id) || id! < 0 || ids.has(id!)) result.unsupported.push(`missing or ambiguous quality/group id ${String(id)}`);
    else ids.set(id!, names);
  };
  const leaf = (entry: ArrQualityEntry, groupId: number | null, groupAllowed?: boolean): string | null => {
    visited++;
    if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
        (entry.items !== undefined && !(Array.isArray(entry.items) && entry.items.length === 0)) ||
        typeof entry.quality?.name !== "string" || !entry.quality.name.trim()) {
      result.unsupported.push("malformed or nested native quality leaf"); return null;
    }
    if ((entry.allowed !== undefined && typeof entry.allowed !== "boolean") ||
        (entry.allowed === undefined && groupAllowed === undefined) ||
        (groupAllowed !== undefined && entry.allowed !== undefined && entry.allowed !== groupAllowed)) {
      result.unsupported.push(`missing or conflicting allowed evidence for ${entry.quality.name}`); return null;
    }
    if (policy.sourceLeaves.length >= 512) { result.unsupported.push("native quality evidence budget exceeded"); return null; }
    const name = entry.quality.name, mapped = mapQualityName(name), allowed = entry.allowed ?? groupAllowed!;
    register(entry.quality.id, mapped ? [mapped] : []);
    policy.sourceLeaves.push({ id: entry.quality.id ?? -1, name, nativeQuality: mapped, allowed, groupId });
    if (!mapped) { if (allowed) result.dropped.push(name); return null; }
    const prior = seen.get(mapped);
    if (prior && (prior.allowed !== allowed || prior.groupId !== groupId)) result.unsupported.push(`contradictory alias allowed/group evidence for ${mapped}`);
    seen.set(mapped, { allowed, groupId });
    if (allowed && !result.allowed.includes(mapped)) result.allowed.push(mapped);
    if (allowed && name !== mapped) result.aliased.push({ from: name, to: mapped });
    return mapped;
  };
  if (!Array.isArray(items) || items.length > 512) result.unsupported.push("native profile items missing or exceed evidence budget");
  else for (const entry of items) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) { result.unsupported.push("malformed native quality item"); continue; }
    if (entry.items === undefined || (Array.isArray(entry.items) && entry.items.length === 0 && entry.quality)) {
      leaf(entry, null); continue;
    }
    if (!Array.isArray(entry.items) || !entry.items.length || entry.items.length > 512 ||
        (entry.allowed !== undefined && typeof entry.allowed !== "boolean") || !Number.isSafeInteger(entry.id) || entry.id! < 0) {
      result.unsupported.push("malformed native quality group"); continue;
    }
    if (visited + entry.items.length > 512) { result.unsupported.push("native quality evidence budget exceeded"); break; }
    const members = entry.items.map(child => leaf(child, entry.id!, entry.allowed)).filter((name): name is string => name !== null);
    register(entry.id, [...new Set(members)]);
    policy.sourceGroups.push({ id: entry.id!, allowed: entry.allowed ?? null, qualityIds: entry.items.map(child => child?.quality?.id ?? -1) });
  }
  const cutoffNames = cutoffId === null ? [] : [...new Set(ids.get(cutoffId) ?? [])];
  if (cutoffNames.length !== 1 || !result.allowed.includes(cutoffNames[0]!)) result.unsupported.push(`cutoff ${String(cutoffId)} is not one unambiguous allowed native quality`);
  else result.cutoff = cutoffNames[0]!;
  if (!result.allowed.length) result.unsupported.push("native profile has no allowed qualities");
  if (result.dropped.length) result.unsupported.push(`unsupported allowed qualities: ${result.dropped.join(", ")}`);
  policy.unrepresentedNativeQualities = QUALITIES.filter(name => !seen.has(name));
  return result;
}

// -- custom formats ----------------------------------------------------------

export interface ArrCfSpecification {
  name?: string;
  implementation?: string;
  negate?: boolean;
  required?: boolean;
  fields?: { name?: string; value?: unknown }[] | { value?: unknown };
}
export interface MappedCustomFormat {
  spec: CustomFormatSpec | null;
  conditions: CFCondition[];
  unsupported: string[];
}
export function mapCustomFormatSpecs(
  specs: ArrCfSpecification[],
  sourceApp?: string
): MappedCustomFormat {
  const result = normalizeArrCustomFormat({ specifications: specs, sourceApp });
  return { ...result, conditions: result.spec?.conditions ?? [] };
}
/** Versioned structural equivalence; invalid-evidence behavior differs even for title-only rules. */
export function customFormatSemanticKey(raw: unknown): string {
  const spec = validateCustomFormatSpec(raw);
  const normalize = (node: CFExpression): unknown => {
    if (node.op === "condition") {
      const { negate, ...condition } = node.condition;
      const leaf = { op: "condition", condition };
      return negate ? { op: "not", node: leaf } : leaf;
    }
    if (node.op === "not") return { op: "not", node: normalize(node.node) };
    return node.nodes.length === 1
      ? normalize(node.nodes[0]!)
      : { op: node.op, nodes: node.nodes.map(normalize) };
  };
  const value = normalize(
    spec.version === 2
      ? spec.expression!
      : { op: "all", nodes: spec.conditions.map((condition) => ({ op: "condition", condition })) }
  );
  const sorted = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(sorted)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([k, v]) => [k, sorted(v)])
          )
        : value;
  return (spec.version === 2 ? "v2:" : "legacy:") + JSON.stringify(sorted(value));
}
// -- naming tokens -----------------------------------------------------------

/** Arr naming token → Mediarr token grammar. Case-insensitive on the Arr side. */
const NAMING_TOKEN_MAP: Record<string, string> = {
  "movie title": "{MovieTitle}",
  "movie cleantitle": "{MovieTitle}",
  "movie titlethe": "{MovieTitle}",
  "release year": "{Year}",
  year: "{Year}",
  "quality full": "{QualityTitle}",
  "quality title": "{QualityTitle}",
  "mediainfo simple": "{MediaInfoSimple}",
  "mediainfo videocodec": "{MediaInfoVideoCodec}",
  "mediainfo audiocodec": "{MediaInfoAudioCodec}",
  "mediainfo audiochannels": "{MediaInfoAudioChannels}",
  "mediainfo videodynamicrange": "{MediaInfoVideoDynamicRange}",
  "mediainfo videodynamicrangetype": "{MediaInfoVideoDynamicRangeType}",
  "release group": "{ReleaseGroup}",
  "edition tags": "{Edition}",
  imdbid: "{ImdbId}",
  "imdb id": "{ImdbId}",
  tmdbid: "{TmdbId}",
  "series title": "{SeriesTitle}",
  "series cleantitle": "{SeriesTitle}",
  "series titlethe": "{SeriesTitle}",
  "episode title": "{EpisodeTitle}",
  "episode cleantitle": "{EpisodeTitle}",
  "air-date": "{AirDate}",
  "air date": "{AirDate}",
  "original title": "{MovieTitle}",
};

export interface MappedTemplate {
  template: string | null;
  substitutions: string[];
  unsupported: string[];
}

/**
 * Maps an Arr format string. Episode designations like "S{season:00}E{episode:00}" become the
 * Mediarr {Episodes} token; {absolute:000} → {AbsoluteEpisode:000}. If ANY token stays
 * unmapped the template is rejected (null) — a half-mapped template would produce wrong paths,
 * so the default stays and the tokens are reported.
 */
export function mapNamingFormat(arrFormat: string): MappedTemplate {
  const substitutions: string[] = [];
  const unsupported: string[] = [];
  let out = arrFormat;

  // episode designation patterns first (span multiple tokens)
  out = out.replace(/S\{season:00\}E\{episode:00\}(?:-E?\{episode:00\})?/gi, () => {
    substitutions.push("S{season:00}E{episode:00} → {Episodes}");
    return "{Episodes}";
  });
  out = out.replace(/\{season:(0+)\}x\{episode:(0+)\}/gi, () => {
    substitutions.push("{season}x{episode} → {Episodes}");
    return "{Episodes}";
  });
  out = out.replace(/\{absolute:(0+)\}/gi, (_m, pad: string) => {
    substitutions.push(`{absolute:${pad}} → {AbsoluteEpisode:${pad}}`);
    return `{AbsoluteEpisode:${pad}}`;
  });
  out = out.replace(/\{season:(0+)\}/gi, (_m, pad: string) => `{Season:${pad}}`);
  out = out.replace(/\{season\}/gi, "{Season}");

  // generic {Token Name} mapping
  out = out.replace(/\{([^{}]+)\}/g, (match, inner: string) => {
    const key = inner.trim().toLowerCase();
    // already a Mediarr token (from the passes above)
    if (
      /^(MovieTitle|Year|Edition|Quality|QualityTitle|MediaInfo[A-Za-z]+|ReleaseGroup|ImdbId|TmdbId|SeriesTitle|Season(:0+)?|Episodes|EpisodeTitle|AbsoluteEpisode(:0+)?|AirDate)$/.test(
        inner.trim()
      )
    ) {
      return match;
    }
    const mapped = NAMING_TOKEN_MAP[key];
    if (mapped) {
      substitutions.push(`{${inner.trim()}} → ${mapped}`);
      return mapped;
    }
    unsupported.push(`{${inner.trim()}}`);
    return match;
  });

  return unsupported.length > 0
    ? { template: null, substitutions, unsupported }
    : { template: out, substitutions, unsupported };
}

// -- Lidarr (music) naming ---------------------------------------------------

/** Lidarr naming token → Mediarr music token. Case-insensitive on the Lidarr side. */
const MUSIC_NAMING_TOKEN_MAP: Record<string, string> = {
  "artist name": "{Artist}",
  "artist cleanname": "{Artist}",
  "artist namethe": "{Artist}",
  "album title": "{Album}",
  "album cleantitle": "{Album}",
  "album titlethe": "{Album}",
  "release year": "{Year}",
  "track title": "{Title}",
  "track cleantitle": "{Title}",
  "medium format": "{Medium}",
};

/**
 * Maps one Lidarr path segment (no "/") to Mediarr's music grammar. {track:00} and {medium:00}
 * keep their padding as {Track:00} and {Disc:00}. As with video formats, any unmapped token
 * rejects the whole segment, so a half-mapped template never names files.
 */
export function mapMusicNamingFormat(lidarrFormat: string): MappedTemplate {
  const substitutions: string[] = [];
  const unsupported: string[] = [];
  const out = lidarrFormat.replace(/\{([^{}]+)\}/g, (match, inner: string) => {
    const raw = inner.trim();
    const numbered = /^(track|medium)(?::(0+))?$/i.exec(raw);
    if (numbered) {
      const token = numbered[1]!.toLowerCase() === "track" ? "Track" : "Disc";
      const mapped = numbered[2] ? `{${token}:${numbered[2]}}` : `{${token}}`;
      substitutions.push(`{${raw}} → ${mapped}`);
      return mapped;
    }
    const mapped = MUSIC_NAMING_TOKEN_MAP[raw.toLowerCase()];
    if (mapped) {
      if (/clean|the$/i.test(raw)) substitutions.push(`{${raw}} → ${mapped}`);
      return mapped;
    }
    unsupported.push(`{${raw}}`);
    return match;
  });
  return unsupported.length > 0
    ? { template: null, substitutions, unsupported }
    : { template: out, substitutions, unsupported };
}
