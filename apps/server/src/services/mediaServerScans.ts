import type { Db } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { sanitizeForEgress } from "@mediarr/networking";

/**
 * ST079: the last scan Mediarr asked a media server for — targeted (one path or section) or a full
 * library refresh — with when it was sent and how long the request took. Kept per integration in
 * app_settings; it records Mediarr's own request, not how long the server spent scanning.
 */
export interface MediaServerScan {
  kind: "targeted" | "full";
  at: string;
  durationMs: number;
  /** what was refreshed, as the client reported it (a section name or the path); null for full */
  target: string | null;
  ok: boolean;
}

const key = (integrationId: string) => `mediaserver.lastScan.${integrationId}`;

export async function recordMediaServerScan(
  db: Db,
  integrationId: string,
  scan: Omit<MediaServerScan, "at"> & { at?: string }
): Promise<void> {
  const value: MediaServerScan = {
    kind: scan.kind,
    at: scan.at ?? nowIso(),
    durationMs: Math.max(0, Math.round(scan.durationMs)),
    target: scan.target === null ? null : sanitizeForEgress(scan.target).value,
    ok: scan.ok,
  };
  const now = nowIso();
  await db
    .insertInto("app_settings")
    .values({ key: key(integrationId), value: JSON.stringify(value), updated_at: now })
    .onConflict((oc) => oc.column("key").doUpdateSet({ value: JSON.stringify(value), updated_at: now }))
    .execute();
}

export async function readMediaServerScans(db: Db): Promise<Map<string, MediaServerScan>> {
  const rows = await db
    .selectFrom("app_settings")
    .select(["key", "value"])
    .where("key", "like", "mediaserver.lastScan.%")
    .execute();
  const out = new Map<string, MediaServerScan>();
  for (const row of rows) {
    try {
      const parsed = JSON.parse(row.value) as MediaServerScan;
      if (parsed && (parsed.kind === "targeted" || parsed.kind === "full") && typeof parsed.at === "string")
        out.set(row.key.slice("mediaserver.lastScan.".length), parsed);
    } catch {
      // a damaged row is simply not shown
    }
  }
  return out;
}

/** Wraps one media-server request so its outcome and duration are recorded either way. */
export async function timedScan<T>(
  db: Db,
  integrationId: string,
  kind: MediaServerScan["kind"],
  run: () => Promise<T>,
  targetOf: (result: T) => string | null
): Promise<T> {
  const started = performance.now();
  try {
    const result = await run();
    await recordMediaServerScan(db, integrationId, {
      kind,
      durationMs: performance.now() - started,
      target: targetOf(result),
      ok: true,
    }).catch(() => undefined);
    return result;
  } catch (error) {
    await recordMediaServerScan(db, integrationId, {
      kind,
      durationMs: performance.now() - started,
      target: null,
      ok: false,
    }).catch(() => undefined);
    throw error;
  }
}
