import type { Db } from "@mediarr/database";
import type { HttpRequester } from "@mediarr/networking";
import type { MigrationPlan, PlanItem, PlanNote, SourceInfo } from "./types.js";

/**
 * Mylar3 migration (P1D slice 1). Mylar speaks its own API (`/api?apikey=…&cmd=…`):
 *  - `getIndex`        → every series (ComicVine id, name, publisher, year, status, totals);
 *  - `getComic&id=`    → one series with its issues and annuals (number, name, dates, status).
 * Issue `status` is Mylar's acquisition state: Downloaded | Wanted | Snatched | Skipped | Ignored |
 * Archived | Failed. Mylar's API does not expose file locations, so file truth for comics comes from
 * Mediarr's own comics library scan once the comics root is mounted — this migration imports
 * identities, monitoring and the donor's own status as evidence, never files.
 */

export interface MylarConnection {
  url: string;
  apiKey: string;
}

export interface MylarIssue {
  comicVineId: string | null;
  number: string;
  name: string | null;
  issueDate: string | null;
  releaseDate: string | null;
  status: string | null;
  annual: boolean;
}

export interface MylarSeries {
  comicVineId: string;
  name: string;
  publisher: string | null;
  year: number | null;
  status: string | null;
  totalIssues: number | null;
  latestIssue: string | null;
  coverUrl: string | null;
  issues: MylarIssue[];
}

export interface MylarSnapshot {
  source: SourceInfo;
  series: MylarSeries[];
}

export async function readMylarSnapshot(
  http: HttpRequester,
  conn: MylarConnection,
  options: { onProgress?: (done: number, total: number) => void; signal?: AbortSignal } = {}
): Promise<MylarSnapshot> {
  const base = conn.url.replace(/\/+$/, "");
  const call = async <T>(cmd: string, params: Record<string, string> = {}): Promise<T> => {
    const url = new URL(`${base}/api`);
    url.searchParams.set("apikey", conn.apiKey);
    url.searchParams.set("cmd", cmd);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await http.request(url, {
      headers: { accept: "application/json" },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const body = res.json() as { success?: boolean; data?: T; error?: unknown };
    if (body.success === false) {
      const err = body.error as { message?: unknown; code?: unknown } | string | undefined;
      const message =
        typeof err === "string"
          ? err
          : err && typeof err === "object"
            ? `${err.code != null ? `${String(err.code)} ` : ""}${String(err.message ?? "unknown error")}`
            : "unknown error";
      throw new Error(`Mylar ${cmd} failed: ${message}`);
    }
    return body.data as T;
  };

  let version: string | null = null;
  try {
    const v = await call<{ version?: string } | string>("getVersion");
    version = typeof v === "string" ? v : (str(v?.version) ?? null);
  } catch {
    version = null;
  }
  const index = (await call<Record<string, unknown>[]>("getIndex")) ?? [];
  const snapshot: MylarSnapshot = { source: { app: "mylar", version, location: base }, series: [] };
  let done = 0;
  for (const row of index) {
    if (options.signal?.aborted) throw new Error("aborted");
    const id = str(row.id);
    const name = str(row.name) ?? "unnamed";
    if (!id) {
      options.onProgress?.(++done, index.length);
      continue;
    }
    let issues: MylarIssue[] = [];
    try {
      const detail = await call<{
        issues?: Record<string, unknown>[];
        annuals?: Record<string, unknown>[];
      }>("getComic", { id });
      issues = [
        ...(detail?.issues ?? []).map((i) => toIssue(i, false)),
        ...(detail?.annuals ?? []).map((i) => toIssue(i, true)),
      ].filter((i): i is MylarIssue => i != null);
    } catch {
      issues = [];
    }
    snapshot.series.push({
      comicVineId: id,
      name,
      publisher: str(row.publisher),
      year: intOrNull(row.year),
      status: str(row.status),
      totalIssues: intOrNull(row.totalIssues),
      latestIssue: str(row.latestIssue),
      coverUrl: str(row.imageURL),
      issues,
    });
    options.onProgress?.(++done, index.length);
  }
  return snapshot;
}

function toIssue(raw: Record<string, unknown>, annual: boolean): MylarIssue | null {
  const number = str(raw.number);
  if (!number) return null;
  return {
    comicVineId: str(raw.id),
    number,
    name: str(raw.name),
    issueDate: str(raw.issueDate),
    releaseDate: str(raw.releaseDate),
    status: str(raw.status),
    annual,
  };
}

// ---------------------------------------------------------------------------
// plan
// ---------------------------------------------------------------------------

export interface ComicSeriesPayload {
  title: string;
  comicVineId: string;
  publisher: string | null;
  startYear: number | null;
  status: "ongoing" | "ended" | "cancelled" | "unknown";
  coverUrl: string | null;
  totalIssues: number | null;
  monitored: boolean;
  issues: {
    identifier: string;
    comicVineId: string | null;
    title: string | null;
    coverDate: string | null;
    storeDate: string | null;
    /** Mylar's own state, kept as evidence and mapped to monitoring */
    donorStatus: string | null;
    monitored: boolean;
  }[];
  /** donor status tally — what Mylar believes it has; file truth follows from the library scan */
  donorCounts: Record<string, number>;
}

/** Mylar issue status → Mediarr monitoring. Downloaded/Wanted/Snatched stay monitored. */
export function issueMonitored(status: string | null): boolean {
  const s = (status ?? "").toLowerCase();
  return !(s === "skipped" || s === "ignored" || s === "archived");
}

export function seriesStatus(status: string | null): ComicSeriesPayload["status"] {
  const s = (status ?? "").toLowerCase();
  if (s === "active" || s === "continuing" || s === "ongoing") return "ongoing";
  if (s === "ended" || s === "completed") return "ended";
  if (s === "cancelled" || s === "canceled") return "cancelled";
  return "unknown";
}

export async function planFromMylar(db: Db, snapshot: MylarSnapshot): Promise<MigrationPlan> {
  const aliases = await db
    .selectFrom("external_aliases")
    .select(["value"])
    .where("provider", "=", "comicvine")
    .where("namespace", "=", "comic-series")
    .execute();
  const existing = new Set(aliases.map((a) => a.value));
  const items: PlanItem[] = [];
  const unsupported: PlanNote[] = [];
  const src = `mylar ${snapshot.source.version ?? "?"}`;

  for (const series of snapshot.series) {
    const donorCounts: Record<string, number> = {};
    for (const issue of series.issues) {
      const key = (issue.status ?? "unknown").toLowerCase();
      donorCounts[key] = (donorCounts[key] ?? 0) + 1;
    }
    const payload: ComicSeriesPayload = {
      title: series.name,
      comicVineId: series.comicVineId,
      publisher: series.publisher,
      startYear: series.year,
      status: seriesStatus(series.status),
      coverUrl: series.coverUrl,
      totalIssues: series.totalIssues,
      monitored: (series.status ?? "").toLowerCase() !== "paused",
      issues: series.issues.map((i) => ({
        identifier: i.annual ? `Annual ${i.number}` : i.number,
        comicVineId: i.comicVineId,
        title: i.name,
        coverDate: i.issueDate,
        storeDate: i.releaseDate,
        donorStatus: i.status,
        monitored: issueMonitored(i.status),
      })),
      donorCounts,
    };
    const summary = Object.entries(donorCounts)
      .map(([k, v]) => `${v} ${k}`)
      .join(", ");
    items.push({
      kind: "comic-series",
      name: series.name,
      action: existing.has(series.comicVineId) ? "skip-exists" : "create",
      detail: `${series.issues.length} issues (${summary || "no issues"}); file truth follows the comics library scan`,
      provenance: `${src}: getComic id=${series.comicVineId}`,
      payload,
    });
    if (series.issues.length === 0) {
      unsupported.push({
        area: "comic-series",
        name: series.name,
        reason: "Mylar returned no issues for this series (getComic empty or failed)",
      });
    }
  }

  return { source: snapshot.source, items, unsupported, conflicts: [] };
}

function str(v: unknown): string | null {
  if (typeof v === "number") return String(v);
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function intOrNull(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string") {
    const n = Number.parseInt(v, 10);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
