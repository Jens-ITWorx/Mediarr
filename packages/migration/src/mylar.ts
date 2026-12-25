import type { Db } from "@mediarr/database";
import { comicVineSeriesTargets, parseIssueIdentifier } from "@mediarr/comics";
import type { HttpRequester } from "@mediarr/networking";
import { matchComicFolders, plainName } from "./library-match.js";
import type { MigrationPlan, PlanItem, PlanNote, SourceInfo } from "./types.js";

/**
 * Mylar3 migration (P1D slice 1). Mylar speaks its own API (`/api?apikey=…&cmd=…`):
 *  - `getIndex`        → every series (ComicVine id, name, publisher, year, status, totals);
 *  - `getComic&id=`    → one series with its issues and annuals (number, name, dates, status).
 * Issue `status` is Mylar's acquisition state: Downloaded | Wanted | Snatched | Skipped | Ignored |
 * Archived | Failed. Mylar's API names each volume's folder but not its files, so file truth for
 * comics comes from Mediarr's own comics library scan once the comics root is mounted — this
 * migration imports identities, monitoring and the donor's own status as evidence, never files. The
 * folder tells which scanned series a volume already is.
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
  /** the volume's own folder, as Mylar sees it; null when this Mylar cannot say */
  folder?: string | null;
  issues: MylarIssue[];
}

export interface MylarSnapshot {
  source: SourceInfo;
  series: MylarSeries[];
  /** Snatches Mylar made through its GetComics direct-download provider; null when history was unreadable. */
  getComicsSnatches?: number | null;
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
  const index = await call<Record<string, unknown>[]>("getIndex");
  if (!Array.isArray(index)) throw new Error("Mylar returned an unreadable series index");
  const snapshot: MylarSnapshot = { source: { app: "mylar", version, location: base }, series: [] };
  try {
    // Mylar names the provider of every snatch, e.g. "DDL(GetComics)"; only the count is kept.
    const history = (await call<Record<string, unknown>[]>("getHistory")) ?? [];
    snapshot.getComicsSnatches = Array.isArray(history)
      ? history.filter((row) => /getcomics/i.test(str(row.Provider ?? row.provider) ?? "")).length
      : null;
  } catch {
    snapshot.getComicsSnatches = null;
  }
  // The only Mylar command that names folders. It is what tells a volume Mediarr already scanned
  // from a new one; without it the plan compares names and asks a person to decide.
  const folders = new Map<string, string>();
  try {
    for (const row of (await call<Record<string, unknown>[]>("seriesjsonListing")) ?? []) {
      const field = (name: string) => str(Object.entries(row).find(([key]) => key.toLowerCase() === name)?.[1]);
      const id = field("comicid");
      const folder = field("comiclocation");
      if (id && folder) folders.set(id, folder);
    }
  } catch (error) {
    if (options.signal?.aborted) throw error;
  }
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
    } catch (error) {
      if (options.signal?.aborted) throw error;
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
      folder: folders.get(id) ?? null,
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
  /** Only these reviewed additions may be made to an existing series. */
  missingIdentifiers?: string[];
  /** The target is a series Mediarr's own scan made of the files in this volume's folder. */
  linkScanned?: true;
  /** Other spellings the scan made of files in the same folder; their issues move to the target. */
  mergeSeriesIds?: string[];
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
  const items: PlanItem[] = [];
  const unsupported: PlanNote[] = [];
  const conflicts: PlanNote[] = [];
  const src = `mylar ${snapshot.source.version ?? "?"}`;

  const scanned = await matchComicFolders(db, snapshot.series);
  const unlinked = await unlinkedSeriesNames(db);
  const taken = new Set([...scanned.values()].flatMap((entry) => [entry.seriesId, ...entry.others]));

  for (const series of snapshot.series) {
    const donorCounts: Record<string, number> = {};
    for (const issue of series.issues) {
      const key = (issue.status ?? "unknown").toLowerCase();
      donorCounts[key] = (donorCounts[key] ?? 0) + 1;
    }
    const { kept, dropped } = oneIssuePerNumber(series.issues);
    if (dropped.length)
      unsupported.push({
        area: "comic-series", name: series.name,
        reason: `Mylar holds two issues with the same number: ${dropped.map((issue) => `#${issue.number} ${issue.name ?? ""}`.trim()).join(", ")} is left out. A series here has one issue per number; the one Mylar has or wants is imported.`,
      });
    const payload: ComicSeriesPayload = {
      title: series.name,
      comicVineId: series.comicVineId,
      publisher: series.publisher,
      startYear: series.year,
      status: seriesStatus(series.status),
      coverUrl: series.coverUrl,
      totalIssues: series.totalIssues,
      monitored: (series.status ?? "").toLowerCase() !== "paused",
      issues: kept.map((i) => ({
        identifier: issueIdentifier(i),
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
    const [volume, other] = await comicVineSeriesTargets(db, series.comicVineId);
    const folder = volume ? undefined : scanned.get(series.comicVineId);
    const target = volume ?? folder?.seriesId;
    const known = target && !other
      ? await db.selectFrom("comic_issues").select("issue_sort_key")
          .where("series_identity_id", "in", [target, ...(folder?.others ?? [])]).execute()
      : [];
    const keys = new Set(known.map((issue) => issue.issue_sort_key));
    const incoming = payload.issues.map((issue) => parseIssueIdentifier(issue.identifier).sortKey);
    const conflict = other || (!folder && keys.size !== known.length);
    // The same title without one shared folder: linking or adding is a person's decision.
    const lookalike = !target && unlinked.some((row) => !taken.has(row.id) && row.name === plainName(series.name) &&
      (row.year == null || series.year == null || row.year === series.year));
    if (lookalike && !conflict) {
      conflicts.push({
        area: "comic-series", name: series.name,
        reason: "A series with this title is already in the library, but Mylar's folder for it holds none of its files. Link that series to ComicVine on its page, then preview again.",
      });
      items.push({
        kind: "comic-series", name: series.name, action: "skip-exists",
        detail: "Not imported: review the series with the same title first.",
        provenance: `${src}: getComic id=${series.comicVineId}`,
        payload,
      });
      continue;
    }
    if (conflict) {
      conflicts.push({
        area: "comic-series", name: series.name,
        reason: "Multiple series or issue identities match this volume. Resolve duplicates before importing.",
      });
    } else if (target) {
      payload.missingIdentifiers = payload.issues
        .filter((_, index) => !keys.has(incoming[index]!))
        .map((issue) => issue.identifier);
      if (folder) {
        payload.linkScanned = true;
        if (folder.others.length) payload.mergeSeriesIds = folder.others;
      }
    }
    const missing = payload.missingIdentifiers?.length ?? 0;
    items.push({
      kind: "comic-series",
      name: series.name,
      action: conflict ? "skip-exists" : !target ? "create" : missing || folder ? "merge" : "skip-exists",
      ...(target && !conflict ? { existingIdentityId: target } : {}),
      detail: folder && !conflict
        ? `Link to the ${known.length} issues Mediarr already scanned in this folder and add ${missing} missing issues. No file moves.`
        : missing
        ? `Add ${missing} missing issues. Preserve existing issues, files and monitoring choices.`
        : `${series.issues.length} issues (${summary || "no issues"}). Scan the comics library to verify files.`,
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

  const getComics = snapshot.getComicsSnatches ?? 0;
  if (getComics > 0) {
    const present = await db
      .selectFrom("indexers")
      .select("id")
      .where((eb) => eb.or([eb("protocol", "=", "getcomics"), eb("name", "=", "GetComics")]))
      .executeTakeFirst();
    items.push({
      kind: "indexer",
      name: "GetComics",
      action: present ? "skip-exists" : "create",
      detail: `Mylar downloaded ${getComics} issues through GetComics (direct download)`,
      provenance: `${src}: getHistory provider DDL(GetComics)`,
      payload: {
        name: "GetComics",
        protocol: "getcomics",
        url: "https://getcomics.org",
        apiKey: null,
        categories: [7030],
        priority: 0,
        enabled: true,
      },
    });
    // No download-client step: Mediarr ships its own GetComics download client (builtinGetComics).
  }

  return { source: snapshot.source, items, unsupported, conflicts };
}

function issueIdentifier(issue: MylarIssue): string {
  return issue.annual ? `Annual ${issue.number}` : issue.number;
}

const HOLDS = ["downloaded", "archived", "snatched", "wanted"];

/** A volume can number two issues alike (two "#0"s): the one Mylar has comes first, then a wanted one. */
function oneIssuePerNumber(issues: readonly MylarIssue[]): { kept: MylarIssue[]; dropped: MylarIssue[] } {
  const rank = (issue: MylarIssue) => {
    const at = HOLDS.indexOf((issue.status ?? "").toLowerCase());
    return at === -1 ? HOLDS.length : at;
  };
  const byNumber = new Map<string, MylarIssue>();
  for (const issue of issues) {
    const key = parseIssueIdentifier(issueIdentifier(issue)).sortKey;
    const current = byNumber.get(key);
    if (!current || rank(issue) < rank(current)) byNumber.set(key, issue);
  }
  const chosen = new Set(byNumber.values());
  return { kept: issues.filter((issue) => chosen.has(issue)), dropped: issues.filter((issue) => !chosen.has(issue)) };
}

/** Series without a ComicVine volume, for recognising a title that has no shared folder. */
async function unlinkedSeriesNames(db: Db): Promise<{ id: string; name: string; year: number | null }[]> {
  const rows = await db
    .selectFrom("comic_series")
    .select(["identity_id", "title", "start_year"])
    .where((eb) => eb.not(eb.exists(eb.selectFrom("external_aliases").select("id")
      .whereRef("external_aliases.identity_id", "=", "comic_series.identity_id")
      .where("provider", "=", "comicvine"))))
    .execute();
  return rows.map((row) => ({ id: row.identity_id, name: plainName(row.title), year: row.start_year }));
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
