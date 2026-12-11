import SqliteDatabase from "better-sqlite3";
import {
  DONOR_DTO_VERSION,
  type DonorSnapshot,
  type DonorMediaItemDTO,
} from "./dtos.js";

function bool(v: unknown): boolean {
  return v === 1 || v === true || v === "1";
}

function jsonOr<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw === "") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Reads an AoNarr donor SQLite database (readonly) into versioned DTOs. Tolerant of the donor's
 * looser data discipline: malformed JSON columns fall back to safe defaults rather than aborting
 * a migration preview. No transformation to the Mediarr shape happens here (M14 owns that).
 */
export function readDonorDatabase(sqlitePath: string): DonorSnapshot {
  const db = new SqliteDatabase(sqlitePath, { readonly: true, fileMustExist: true });
  try {
    const rows = <T = Record<string, unknown>>(table: string): T[] => {
      try {
        return db.prepare(`SELECT * FROM ${table}`).all() as T[];
      } catch {
        return []; // older donor DBs may predate some tables
      }
    };

    return {
      dtoVersion: DONOR_DTO_VERSION,
      mediaItems: rows("media_items").map(
        (r): DonorMediaItemDTO => ({
          id: r["id"] as number,
          type: r["type"] as string,
          title: r["title"] as string,
          sortTitle: (r["sort_title"] as string) ?? null,
          year: (r["year"] as number) ?? null,
          overview: (r["overview"] as string) ?? null,
          posterUrl: (r["poster_url"] as string) ?? null,
          externalIds: jsonOr(r["external_ids"], {}),
          path: (r["path"] as string) ?? null,
          rootFolderId: (r["root_folder_id"] as number) ?? null,
          qualityProfileId: (r["quality_profile_id"] as number) ?? null,
          monitored: bool(r["monitored"]),
          hasFile: bool(r["has_file"]),
          quality: (r["quality"] as string) ?? null,
          protected: bool(r["protected"]),
          status: (r["status"] as string) ?? null,
          addedAt: (r["added_at"] as string) ?? null,
          releaseDate: (r["release_date"] as string) ?? null,
        })
      ),
      episodes: rows("episodes").map((r) => ({
        id: r["id"] as number,
        mediaItemId: r["media_item_id"] as number,
        seasonNumber: r["season_number"] as number,
        episodeNumber: r["episode_number"] as number,
        title: (r["title"] as string) ?? null,
        airDate: (r["air_date"] as string) ?? null,
        overview: (r["overview"] as string) ?? null,
        monitored: bool(r["monitored"]),
        hasFile: bool(r["has_file"]),
        quality: (r["quality"] as string) ?? null,
        filePath: (r["file_path"] as string) ?? null,
      })),
      subItems: rows("sub_items").map((r) => ({
        id: r["id"] as number,
        mediaItemId: r["media_item_id"] as number,
        title: r["title"] as string,
        releaseDate: (r["release_date"] as string) ?? null,
        externalId: (r["external_id"] as string) ?? null,
        externalProvider: (r["external_provider"] as string) ?? null,
        monitored: bool(r["monitored"]),
        hasFile: bool(r["has_file"]),
        quality: (r["quality"] as string) ?? null,
        filePath: (r["file_path"] as string) ?? null,
      })),
      rootFolders: rows("root_folders").map((r) => ({
        id: r["id"] as number,
        path: r["path"] as string,
        mediaType: (r["media_type"] as string) ?? null,
      })),
      qualityProfiles: rows("quality_profiles").map((r) => ({
        id: r["id"] as number,
        name: r["name"] as string,
        allowedQualities: jsonOr(r["allowed_qualities"], []),
        cutoff: (r["cutoff"] as string) ?? null,
        minFormatScore: (r["min_format_score"] as number) ?? null,
      })),
      qualities: rows("qualities").map((r) => ({
        id: r["id"] as number,
        name: r["name"] as string,
        rank: r["rank"] as number,
        minSizeMb: (r["min_size_mb"] as number) ?? null,
        maxSizeMb: (r["max_size_mb"] as number) ?? null,
        preferredSizeMb: (r["preferred_size_mb"] as number) ?? null,
      })),
      customFormats: rows("custom_formats").map((r) => ({
        id: r["id"] as number,
        name: r["name"] as string,
        patterns: (r["patterns"] as string) ?? "[]",
        mediaTypes: jsonOr(r["media_types"], null),
        trashId: (r["trash_id"] as string) ?? null,
      })),
      indexers: rows("indexers").map((r) => ({
        id: r["id"] as number,
        name: r["name"] as string,
        protocol: r["protocol"] as string,
        url: r["url"] as string,
        apiKey: (r["api_key"] as string) ?? null,
        categories: (r["categories"] as string) ?? null,
        mediaTypes: jsonOr(r["media_types"], null),
        enabled: bool(r["enabled"]),
        priority: (r["priority"] as number) ?? null,
        config: (r["config"] as string) ?? null,
      })),
      downloadClients: rows("download_clients").map((r) => ({
        id: r["id"] as number,
        name: r["name"] as string,
        type: r["type"] as string,
        host: (r["host"] as string) ?? null,
        port: (r["port"] as number) ?? null,
        useSsl: bool(r["use_ssl"]),
        username: (r["username"] as string) ?? null,
        password: (r["password"] as string) ?? null,
        apiKey: (r["api_key"] as string) ?? null,
        category: (r["category"] as string) ?? null,
        enabled: bool(r["enabled"]),
        audioOnly: bool(r["audio_only"]),
      })),
      tags: rows("tags").map((r) => ({ id: r["id"] as number, name: r["name"] as string })),
      settings: rows("settings").map((r) => ({
        key: r["key"] as string,
        value: r["value"] as string,
      })),
    };
  } finally {
    db.close();
  }
}

/** Redacts credential fields for any user-facing migration preview/report. */
export function redactSnapshot(snapshot: DonorSnapshot): DonorSnapshot {
  return {
    ...snapshot,
    indexers: snapshot.indexers.map((i) => ({ ...i, apiKey: i.apiKey ? "[REDACTED]" : null })),
    downloadClients: snapshot.downloadClients.map((c) => ({
      ...c,
      password: c.password ? "[REDACTED]" : null,
      apiKey: c.apiKey ? "[REDACTED]" : null,
    })),
    settings: snapshot.settings.map((s) =>
      /key|token|secret|password/i.test(s.key) ? { ...s, value: "[REDACTED]" } : s
    ),
  };
}
