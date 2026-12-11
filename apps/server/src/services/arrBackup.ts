import SqliteDatabase from "better-sqlite3";
import { createHash } from "node:crypto";
import { readZipMemory } from "@mediarr/storage";
import type { ArrSnapshot } from "@mediarr/migration";

export const ARR_BACKUP_MAX_BYTES = 32 * 1024 ** 2;
const commonQualities: Record<number, string> = {
  0: "Unknown", 1: "SDTV", 2: "DVD", 3: "WEBDL-1080p", 4: "HDTV-720p", 5: "WEBDL-720p",
  6: "Bluray-720p", 7: "Bluray-1080p", 8: "WEBDL-480p", 9: "HDTV-1080p", 10: "Raw-HD",
  12: "WEBRip-480p", 14: "WEBRip-720p", 15: "WEBRip-1080p", 16: "HDTV-2160p",
  17: "WEBRip-2160p", 18: "WEBDL-2160p", 19: "Bluray-2160p",
};
// Upstream Quality.cs differs for the same numeric ids; never cross-map apps or use edited titles.
const qualities = {
  sonarr: { ...commonQualities, 13: "Bluray-480p", 20: "Bluray-1080p Remux", 21: "Bluray-2160p Remux", 22: "Bluray-576p" },
  radarr: { ...commonQualities, 20: "Bluray-480p", 21: "Bluray-576p", 22: "BR-DISK", 23: "DVD-R", 24: "WORKPRINT", 25: "CAM", 26: "TELESYNC", 27: "TELECINE", 28: "DVDSCR", 29: "REGIONAL", 30: "Remux-1080p", 31: "Remux-2160p" },
};
const jsonColumns = new Set(["items", "formatItems", "language", "settings", "specifications", "tags"]);
function camel(key: string) { return key.charAt(0).toLowerCase() + key.slice(1); }
function decode(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => {
    const name = camel(key);
    if (jsonColumns.has(name) && typeof value === "string") {
      if (value.length > 2 * 1024 ** 2) throw new Error("Backup configuration value budget exceeded");
      value = JSON.parse(value);
    }
    if (["upgradeAllowed", "enableRss", "enableAutomaticSearch", "enableInteractiveSearch"].includes(name)) {
      if (value !== 0 && value !== 1) throw new Error("Invalid backup boolean");
      value = value === 1;
    }
    return [name, value];
  }));
}

/** Configuration-only source. No config.xml secrets, library rows, paths, jobs or host writes. */
export async function readArrBackup(input: Buffer, app: "sonarr" | "radarr"): Promise<ArrSnapshot> {
  const files = await readZipMemory(input, ["sonarr.db", "nzbdrone.db", "radarr.db", "INFO"], {
    maxInputBytes: ARR_BACKUP_MAX_BYTES, maxEntries: 32, maxTotalBytes: 128 * 1024 ** 2,
  });
  const dbNames = ["sonarr.db", "nzbdrone.db", "radarr.db"].filter((name) => files.has(name));
  if (dbNames.length !== 1 || (app === "radarr" ? dbNames[0] !== "radarr.db" : dbNames[0] === "radarr.db"))
    throw new Error("Backup must contain exactly one matching application database");
  const bytes = files.get(dbNames[0]!)!;
  if (bytes.subarray(0, 16).toString("ascii") !== "SQLite format 3\0") throw new Error("Backup is not SQLite");
  const sqlite = new SqliteDatabase(bytes, { readonly: true });
  try {
    sqlite.pragma("trusted_schema = OFF"); sqlite.pragma("query_only = ON");
    const tables = new Set((sqlite.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all() as { name: string }[]).map((row) => row.name));
    for (const required of ["QualityProfiles", "QualityDefinitions", "Tags", "Indexers"])
      if (!tables.has(required)) throw new Error("Unsupported backup configuration schema");
    const read = (table: string, required = true) => {
      if (!tables.has(table)) { if (required) throw new Error("Unsupported backup configuration table"); return []; }
      // All callers use literal table names; never accept an uploaded SQL identifier or a view.
      const rows = sqlite.prepare(`SELECT * FROM "${table}" LIMIT 2001`).all() as Record<string, unknown>[];
      if (rows.length > 2000) throw new Error("Backup configuration row budget exceeded");
      return rows.map(decode);
    };
    const quality = (value: unknown) => {
      const names: Record<number, string> = qualities[app];
      if (!Number.isSafeInteger(value) || !Object.hasOwn(names, value as number)) throw new Error("Unknown backup quality id");
      return { id: value, name: names[value as number] };
    };
    const mapItems = (value: unknown, depth = 0): unknown[] => {
      if (!Array.isArray(value) || value.length > 100 || depth > 1) throw new Error("Unsupported backup quality groups");
      return value.map((raw) => {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Invalid backup quality item");
        const row = decode(raw as Record<string, unknown>);
        if (row.allowed !== true && row.allowed !== false && row.allowed !== 0 && row.allowed !== 1) throw new Error("Invalid backup quality choice");
        const { items: children, ...leaf } = row;
        return { ...leaf, allowed: row.allowed === true || row.allowed === 1,
          ...(row.quality != null ? { quality: quality(typeof row.quality === "object" ? (row.quality as { id?: unknown }).id : row.quality) } : {}),
          ...(Array.isArray(children) && children.length ? { items: mapItems(children, depth + 1) } : {}) };
      });
    };
    const profiles = read("QualityProfiles").map((row) => ({ ...row, items: mapItems(row.items),
      ...(Array.isArray(row.formatItems) ? { formatItems: row.formatItems.map((item) => decode(item as Record<string, unknown>)) } : {}),
    }));
    const tags = read("Tags").map((row) => {
      if (!Number.isSafeInteger(row.id) || typeof row.label !== "string") throw new Error("Invalid backup tag");
      return { id: row.id as number, label: row.label };
    });
    const indexers = read("Indexers").map((row) => {
      if (!row.settings || typeof row.settings !== "object" || Array.isArray(row.settings)) throw new Error("Invalid backup indexer settings");
      return { ...row, fields: Object.entries(row.settings).map(([name, value]) => ({ name, value })) };
    });
    const rawInfo = files.get("INFO");
    const info = rawInfo && rawInfo.length <= 1024 ? rawInfo.toString("utf8").split(/\r?\n/)[0] : null;
    return {
      source: { app, version: info && /^v?\d+(\.\d+){1,4}$/.test(info) ? info.replace(/^v/, "") : null,
        location: `backup-sha256:${createHash("sha256").update(input).digest("hex")}` },
      movies: [], series: [], episodesBySeriesId: new Map(), artists: [], albumsByArtistId: new Map(),
      tracksByAlbumId: new Map(), authors: [], qualityProfiles: profiles,
      qualityDefinitions: read("QualityDefinitions").map((row) => ({ ...row, quality: quality(row.quality) })),
      customFormats: read("CustomFormats", false), namingConfig: null, delayProfiles: [],
      releaseProfiles: null, tags, rootFolders: [], indexers, downloadClients: [], languageProfiles: [],
    };
  } finally { sqlite.close(); }
}
