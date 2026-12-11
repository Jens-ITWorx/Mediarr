import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { JobContext } from "@mediarr/jobs";
import {
  containPath,
  isWithin,
  realPathAllowingMissing,
  type ImportCandidate,
} from "@mediarr/workbench";
import { postWorkbenchScanBodySchema } from "@mediarr/contracts/requests/workbench";
import { adultEnabled, adultNotFound, isAdultRootId, mentionsAdultText } from "./adultScope.js";
import type { Runtime } from "./runtime.js";

type Workbench = Pick<Runtime["workbench"], "analyze" | "roots">;
const MAX_RESULT_BYTES = 8 * 1024 * 1024;
const selectedSchema = z
  .object({
    path: z.string().min(1).max(16_384),
    rootId: z.string().min(1).max(500),
    rootPath: z.string().min(1).max(16_384),
    private: z.boolean(),
  })
  .strict();
const payloadSchema = z
  .object({
    version: z.literal(1),
    scanId: z.string().uuid(),
    actorUserId: z.string().uuid(),
    files: z.array(selectedSchema).min(1).max(5000),
    repairReason: z.string().max(10_000).optional(),
    domain: postWorkbenchScanBodySchema.shape.domain,
  })
  .strict();
type ScanPayload = z.infer<typeof payloadSchema>;
type Selection = ScanPayload["files"][number];
const identitySchema = z
  .object({
    dev: z.string(),
    ino: z.string(),
    size: z.string(),
    mtime: z.string(),
    ctime: z.string(),
  })
  .strict();
type Identity = z.infer<typeof identitySchema>;
interface ScanItem {
  index: number;
  identity: Identity;
  candidate: ImportCandidate;
}
export interface WorkbenchScanResult {
  version: 1;
  scanId: string;
  total: number;
  scanned: number;
  remaining: number;
  incomplete: boolean;
  stoppedReason: "interrupted" | "budget" | "complete";
  items: ScanItem[];
}
const unavailable = () =>
  new AppError(
    ErrorCode.CONFLICT,
    "The selected scan paths or current authority are unavailable. Review the selection again.",
    409
  );
const notFound = () => new AppError(ErrorCode.NOT_FOUND, "Workbench scan not found.", 404);
async function actor(db: Db, id: string, admin: boolean) {
  const user = await db
    .selectFrom("users")
    .select(["id", "role", "disabled_at"])
    .where("id", "=", id)
    .executeTakeFirst();
  if (!user || user.disabled_at || (admin && user.role !== "admin")) throw notFound();
  const permission = await db
    .selectFrom("user_permissions")
    .select("permission")
    .where("user_id", "=", id)
    .where("permission", "=", "adult")
    .executeTakeFirst();
  return { user, adult: Boolean(permission) && (await adultEnabled(db)) };
}
async function privatePath(file: string, workbench: Workbench): Promise<boolean> {
  for (const root of workbench.roots().filter((r) => isAdultRootId(r.id) || r.domain === "adult")) {
    if (
      isWithin(path.resolve(root.path), path.resolve(file)) ||
      isWithin(await realPathAllowingMissing(root.path), await realPathAllowingMissing(file))
    )
      return true;
  }
  return false;
}
async function prove(file: string, workbench: Workbench, adult: boolean, selected?: Selection) {
  try {
    const roots = workbench.roots();
    const root =
      selected &&
      roots.find((r) => r.id === selected.rootId && path.resolve(r.path) === selected.rootPath);
    if (selected && !root) throw unavailable();
    const contained = await containPath(file, root ? [root] : roots);
    const privateFile =
      Boolean(selected?.private) ||
      isAdultRootId(contained.root.id) ||
      (await privatePath(contained.realPath, workbench));
    if (privateFile && !adult) throw adultNotFound();
    const info = await lstat(contained.absolutePath, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink()) throw unavailable();
    const identity: Identity = {
      dev: String(info.dev),
      ino: String(info.ino),
      size: String(info.size),
      mtime: String(info.mtimeNs),
      ctime: String(info.ctimeNs),
    };
    return {
      identity,
      selected: {
        path: contained.absolutePath,
        rootId: contained.root.id,
        rootPath: path.resolve(contained.root.path),
        private: privateFile,
      },
    };
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 404) throw error;
    throw unavailable();
  }
}
const sameIdentity = (a: Identity, b: Identity) => JSON.stringify(a) === JSON.stringify(b);

export async function prepareWorkbenchScan(
  db: Db,
  workbench: Workbench,
  actorUserId: string,
  input: unknown
) {
  const body = postWorkbenchScanBodySchema.parse(input);
  if ((body.repairReason?.length ?? 0) > 10_000) throw unavailable();
  let scope = await actor(db, actorUserId, true);
  const files: Selection[] = [];
  const seen = new Set<string>();
  for (const file of body.files) {
    if (files.length % 20 === 0) scope = await actor(db, actorUserId, true);
    const current = await prove(file, workbench, scope.adult);
    if (seen.has(current.selected.path)) continue;
    seen.add(current.selected.path);
    files.push(current.selected);
  }
  const payload: ScanPayload = {
    version: 1,
    scanId: randomUUID(),
    actorUserId,
    files,
    ...(body.repairReason ? { repairReason: body.repairReason } : {}),
    ...(body.domain ? { domain: body.domain } : {}),
  };
  const privateScan = files.some((file) => file.private);
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        actorUserId,
        files,
        repairReason: body.repairReason ?? null,
        domain: body.domain ?? null,
      })
    )
    .digest("hex");
  return {
    payload,
    resourceRef: `${privateScan ? "adult-" : ""}workbench-scan:${payload.scanId}`,
    idempotencyKey: `workbench-scan:${digest}`,
  };
}

/** Read-only analysis. Every generated candidate remains a preview, never an effect grant. */
export async function runWorkbenchScan(
  ctx: JobContext,
  db: Db,
  workbench: Workbench
): Promise<WorkbenchScanResult> {
  const parsed = payloadSchema.safeParse(ctx.payload);
  if (!parsed.success) throw unavailable();
  const payload = parsed.data;
  const job = await db
    .selectFrom("jobs")
    .select(["actor_user_id", "type", "resource_ref"])
    .where("id", "=", ctx.jobId)
    .executeTakeFirst();
  if (
    !job ||
    job.type !== "workbench.scan" ||
    job.actor_user_id !== payload.actorUserId ||
    job.resource_ref !==
      `${payload.files.some((f) => f.private) ? "adult-" : ""}workbench-scan:${payload.scanId}`
  )
    throw unavailable();
  const fence = async () => {
    ctx.signal.throwIfAborted();
    await ctx.assertActive?.();
    ctx.signal.throwIfAborted();
  };
  let scope = await actor(db, payload.actorUserId, true);
  const result: WorkbenchScanResult = {
    version: 1,
    scanId: payload.scanId,
    total: payload.files.length,
    scanned: 0,
    remaining: payload.files.length,
    incomplete: true,
    stoppedReason: "interrupted",
    items: [],
  };
  let resultBytes = 4096;
  const siblingCache = new Map<string, number>();
  let checkpointAt = Date.now();
  const checkpoint = async () => {
    await fence();
    await ctx.checkpointResult?.(result);
    checkpointAt = Date.now();
  };
  await checkpoint();
  for (let index = 0; index < payload.files.length; index++) {
    await fence();
    const selected = payload.files[index]!;
    if (index % 20 === 0 || selected.private || (await privatePath(selected.path, workbench)))
      scope = await actor(db, payload.actorUserId, true);
    const before = await prove(selected.path, workbench, scope.adult, selected);
    await fence();
    const candidates = await workbench.analyze([selected.path], {
      signal: ctx.signal,
      siblingCache,
      ...(payload.repairReason ? { repairReason: payload.repairReason } : {}),
      ...(payload.domain ? { domain: payload.domain } : {}),
    });
    await fence();
    if (selected.private || (await privatePath(selected.path, workbench)))
      scope = await actor(db, payload.actorUserId, true);
    const after = await prove(selected.path, workbench, scope.adult, selected);
    if (
      !sameIdentity(before.identity, after.identity) ||
      candidates.length !== 1 ||
      candidates[0]?.filePath !== selected.path
    )
      throw unavailable();
    const item = { index, identity: after.identity, candidate: candidates[0] };
    const bytes = Buffer.byteLength(JSON.stringify(item), "utf8") + 1;
    if (resultBytes + bytes > MAX_RESULT_BYTES) {
      result.stoppedReason = "budget";
      await checkpoint();
      return result;
    }
    result.items.push(item);
    resultBytes += bytes;
    result.scanned++;
    result.remaining--;
    await ctx.setProgress(result.scanned, result.total, "files", "analyzing");
    if (result.scanned % 10 === 0 || Date.now() - checkpointAt >= 1000) await checkpoint();
  }
  await actor(db, payload.actorUserId, true);
  await fence();
  result.incomplete = false;
  result.stoppedReason = "complete";
  await checkpoint();
  return result;
}

const resultSchema = z
  .object({
    version: z.literal(1),
    scanId: z.string().uuid(),
    total: z.number().int().min(1).max(5000),
    scanned: z.number().int().min(0).max(5000),
    remaining: z.number().int().min(0).max(5000),
    incomplete: z.boolean(),
    stoppedReason: z.enum(["interrupted", "budget", "complete"]),
    items: z
      .array(
        z
          .object({
            index: z.number().int().min(0).max(4999),
            identity: identitySchema,
            candidate: z
              .object({
                filePath: z.string(),
                destinationPreview: z.string().nullable(),
                status: z.enum(["matched", "review", "unsupported"]),
              })
              .passthrough(),
          })
          .strict()
      )
      .max(5000),
  })
  .strict();

export async function readWorkbenchScan(
  db: Db,
  workbench: Workbench,
  jobId: string,
  readerUserId: string,
  mode: "read" | "retry" | "cancel" | "status" = "read"
) {
  let scope = await actor(db, readerUserId, true);
  const job = await db
    .selectFrom("jobs")
    .selectAll()
    .where("id", "=", jobId)
    .where("type", "=", "workbench.scan")
    .executeTakeFirst();
  if (!job || (job.actor_user_id !== readerUserId && scope.user.role !== "admin")) throw notFound();
  let raw: unknown;
  try {
    raw = JSON.parse(job.payload);
  } catch {
    throw notFound();
  }
  const parsed = payloadSchema.safeParse(raw);
  if (!parsed.success || parsed.data.actorUserId !== job.actor_user_id) throw notFound();
  const payload = parsed.data;
  if (payload.files.some((f) => f.private) && !scope.adult) throw adultNotFound();
  if (mode === "status" || mode === "cancel") {
    // Polling discloses no paths or candidates. Recheck current declared privacy without N file stats.
    if (
      !(await actor(db, readerUserId, true)).adult &&
      payload.files.some(
        (file) =>
          file.private ||
          workbench
            .roots()
            .some(
              (root) =>
                (isAdultRootId(root.id) || root.domain === "adult") &&
                isWithin(path.resolve(root.path), file.path)
            )
      )
    )
      throw adultNotFound();
    return { job, payload, result: null, candidates: [] };
  }
  // Re-prove every selected path, including unfinished files, before disclosing the selection.
  const current: Identity[] = [];
  let privateExposure = payload.files.some((file) => file.private);
  for (let index = 0; index < payload.files.length; index++) {
    const selected = payload.files[index]!;
    if (index % 20 === 0 || selected.private) scope = await actor(db, readerUserId, true);
    const proven = await prove(selected.path, workbench, scope.adult, selected);
    current.push(proven.identity);
    privateExposure ||= proven.selected.private;
  }
  let result: z.infer<typeof resultSchema> | null = null;
  if (job.result && mode === "read") {
    try {
      if (Buffer.byteLength(job.result, "utf8") <= MAX_RESULT_BYTES)
        result = resultSchema.parse(JSON.parse(job.result));
    } catch {
      throw unavailable();
    }
    if (
      !result ||
      result.scanId !== payload.scanId ||
      result.total !== payload.files.length ||
      result.scanned !== result.items.length ||
      result.remaining !== result.total - result.scanned
    )
      throw unavailable();
    const seen = new Set<number>();
    for (const item of result.items) {
      const selected = payload.files[item.index];
      if (
        !selected ||
        seen.has(item.index) ||
        item.candidate.filePath !== selected.path ||
        !sameIdentity(item.identity, current[item.index]!)
      )
        throw unavailable();
      seen.add(item.index);
      const fresh = await actor(db, readerUserId, true);
      const privateCandidate = mentionsAdultText(
        item.candidate,
        workbench.roots().find((r) => isAdultRootId(r.id))?.path ?? null
      );
      privateExposure ||= privateCandidate;
      if (!fresh.adult && privateCandidate) throw adultNotFound();
      if (item.candidate.destinationPreview) {
        const target = await containPath(
          item.candidate.destinationPreview,
          workbench.roots()
        ).catch(() => {
          throw unavailable();
        });
        const privateTarget =
          isAdultRootId(target.root.id) || (await privatePath(target.realPath, workbench));
        privateExposure ||= privateTarget;
        if (!fresh.adult && privateTarget) throw adultNotFound();
      }
    }
  }
  const finalScope = await actor(db, readerUserId, true);
  if (!finalScope.adult && privateExposure) throw adultNotFound();
  return { job, payload, result, candidates: result?.items.map((item) => item.candidate) ?? [] };
}
