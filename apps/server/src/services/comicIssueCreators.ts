import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import {
  COMIC_CREATOR_LIMITATIONS,
  comicCreatorFilterSchema,
  type ComicCreatorCredit,
  type ComicCreatorSource,
  type ComicIssueCreators as ComicIssueCreatorsDto,
} from "@mediarr/contracts/requests/comic-issue-creators";
import {
  nowIso,
  sql,
  type Db,
  type ComicIssueCreatorObservationsTable,
  type ComicIssueCreatorLabelsTable,
} from "@mediarr/database";
import { readComicCreatorLabels } from "@mediarr/comics";
import { capturePlacementIdentity, isWithin, type RegisteredRoot } from "@mediarr/storage";
import { containPath } from "@mediarr/workbench";
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const comicCreatorLabelKey = (label: string) =>
  createHash("sha256").update(label).digest("hex");
const label = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value));
const providerSchema = z
  .object({
    issueId: z.string().regex(/^4000-[1-9]\d*$/),
    complete: z.boolean(),
    credits: z
      .array(z.object({ name: label, role: z.string().max(128).nullable() }).strict())
      .max(128),
  })
  .strict();
const hex = z
  .string()
  .regex(/^[a-f0-9]{64}$/)
  .nullable();
const bindingSchema = z
  .object({
    version: z.literal(1),
    kind: z.enum(["comicinfo", "comicvine"]),
    assetDigest: hex,
    rootDigest: hex,
    placementDigest: hex,
    fieldDigest: hex,
    aliasDigest: hex,
    privacyDigest: z.string().regex(/^[a-f0-9]{64}$/),
    reference: z.string().min(1).max(64),
  })
  .strict();
type Binding = z.infer<typeof bindingSchema>;
type Fence = { signal: AbortSignal; assertActive: (db?: Db) => Promise<void> };
type Context = {
  issueId: string;
  seriesId: string;
  seriesTitle: string;
  identifier: string;
  title: string | null;
  assetId: string | null;
  assetPath: string | null;
  assetSize: number | null;
  assetMtime: string | null;
  assetDevice: string | null;
  assetInode: string | null;
  assetDigest: string | null;
  rootDigest: string;
  privacyDigest: string;
  privateSource: boolean;
  readable: boolean;
  provider: { fieldDigest: string; aliasDigest: string; reference: string; value: unknown } | null;
};
function changed(): never {
  throw new AppError(
    ErrorCode.CONFLICT,
    "Comic source changed. Observe its current metadata again.",
    409
  );
}
const sourceKinds = ["comicinfo", "comicvine"] as const;
/** Small hashes bind the native row/config frame; GET never reopens archives or certifies live bytes. */
export class ComicIssueCreators {
  constructor(
    private readonly db: Db,
    private readonly roots: () => readonly RegisteredRoot[]
  ) {}
  private async contexts(ids: readonly string[], db = this.db): Promise<Map<string, Context>> {
    const result = new Map<string, Context>();
    if (!ids.length) return result;
    const manifest = this.roots(),
      roots = manifest.filter((root) => root.kind === "library" && root.domain === "comic"),
      adultRoots = manifest.filter((root) => root.domain === "adult"),
      rootDigest = digest(manifest);
    const rows = await db
      .selectFrom("comic_issues as i")
      .innerJoin("comic_series as s", "s.identity_id", "i.series_identity_id")
      .leftJoin("file_assets as a", "a.id", "i.file_asset_id")
      .select([
        "i.identity_id",
        "i.series_identity_id",
        "i.issue_identifier",
        "i.title",
        "i.file_asset_id",
        "s.title as series_title",
        "a.id as asset_id",
        "a.path",
        "a.size_bytes",
        "a.mtime",
        "a.device_id",
        "a.inode",
        "a.missing_since",
        "a.post_processing_until",
      ])
      .select(
        sql<number>`case when exists(select 1 from adult_scenes adult_binding where adult_binding.file_asset_id=a.id) then 1 else 0 end`.as(
          "adult_binding"
        )
      )
      .where("i.identity_id", "in", [...ids])
      .execute();
    const namespaces = new Map<string, { device: string; inode: string }>();
    const namespace = (device: string | null, inode: string | null) =>
      device !== null &&
      inode !== null &&
      /^(?:0|[1-9]\d{0,63})$/.test(device) &&
      /^[1-9]\d{0,63}$/.test(inode)
        ? `${device}:${inode}`
        : null;
    for (const row of rows) {
      const key = namespace(row.device_id, row.inode);
      if (key && row.device_id !== null && row.inode !== null)
        namespaces.set(key, { device: row.device_id, inode: row.inode });
    }
    const physicalAliases = namespaces.size
      ? await db
          .selectFrom("file_assets")
          .select(["id", "path", "device_id", "inode"])
          .select(
            sql<number>`case when exists(select 1 from adult_scenes adult_binding where adult_binding.file_asset_id=file_assets.id) then 1 else 0 end`.as(
              "adult_binding"
            )
          )
          .where((eb) =>
            eb.or(
              [...namespaces.values()].map((value) =>
                eb.and([eb("device_id", "=", value.device), eb("inode", "=", value.inode)])
              )
            )
          )
          .orderBy("id")
          .limit(5001)
          .execute()
      : [];
    const aliasFrames = new Map<string, typeof physicalAliases>();
    for (const alias of physicalAliases) {
      const key = namespace(alias.device_id, alias.inode);
      if (!key) continue;
      const group = aliasFrames.get(key) ?? [];
      group.push(alias);
      aliasFrames.set(key, group);
    }
    const fields = await db
      .selectFrom("metadata_fields")
      .selectAll()
      .where("identity_id", "in", [...ids])
      .where("field", "=", "issueCreatorCredits")
      .where("source_provider", "=", "comicvine")
      .where("stale", "=", 0)
      .where(sql<boolean>`length(value)<=32768`)
      .execute();
    const aliases = await db
      .selectFrom("external_aliases")
      .selectAll()
      .where("identity_id", "in", [...ids])
      .where("provider", "=", "comicvine")
      .where("namespace", "=", "comic-issue")
      .where(sql<boolean>`length(value)<=64`)
      .limit(1001)
      .execute();
    const values = [...new Set(aliases.map((alias) => alias.value))];
    const holders = values.length
      ? await db
          .selectFrom("external_aliases")
          .select(["identity_id", "value"])
          .where("provider", "=", "comicvine")
          .where("namespace", "=", "comic-issue")
          .where("value", "in", values)
          .limit(2001)
          .execute()
      : [];
    const fieldById = new Map(fields.map((field) => [field.identity_id, field]));
    const aliasById = new Map<string, typeof aliases>();
    for (const alias of aliases) {
      const entries = aliasById.get(alias.identity_id) ?? [];
      entries.push(alias);
      aliasById.set(alias.identity_id, entries);
    }
    const holderByValue = new Map<string, Set<string>>();
    for (const holder of holders) {
      const entries = holderByValue.get(holder.value) ?? new Set<string>();
      entries.add(holder.identity_id);
      holderByValue.set(holder.value, entries);
    }
    for (const row of rows) {
      const ns = namespace(row.device_id, row.inode),
        frame = ns ? (aliasFrames.get(ns) ?? []) : [];
      const privatePath = (file: string | null) =>
        Boolean(
          file && adultRoots.some((root) => isWithin(path.resolve(root.path), path.resolve(file)))
        );
      const privateSource =
        row.adult_binding === 1 ||
        privatePath(row.path) ||
        physicalAliases.length > 5000 ||
        Boolean(ns && !frame.some((alias) => alias.id === row.asset_id)) ||
        frame.some((alias) => alias.adult_binding === 1 || privatePath(alias.path));
      const privacyDigest = digest({
        rootDigest,
        frame: frame.map((alias) => ({
          id: alias.id,
          path: alias.path,
          device: alias.device_id,
          inode: alias.inode,
          adult: alias.adult_binding,
        })),
        directAdult: row.adult_binding,
        privateSource,
      });
      const asset = row.asset_id
        ? {
            id: row.asset_id,
            path: row.path,
            size: row.size_bytes,
            mtime: row.mtime,
            device: row.device_id,
            inode: row.inode,
            missing: row.missing_since,
            processing: row.post_processing_until,
          }
        : null;
      const readable = Boolean(
        asset &&
        ns &&
        !privateSource &&
        row.path &&
        row.missing_since === null &&
        (!row.post_processing_until || row.post_processing_until <= nowIso()) &&
        roots.some(
          (root) =>
            isWithin(path.resolve(root.path), path.resolve(row.path!)) &&
            !(root.excludedPaths ?? []).some((excluded) =>
              isWithin(path.resolve(excluded), path.resolve(row.path!))
            )
        )
      );
      const candidates = aliasById.get(row.identity_id) ?? [],
        alias = candidates.length === 1 ? candidates[0] : undefined,
        field = fieldById.get(row.identity_id);
      let provider: Context["provider"] = null;
      if (
        aliases.length <= 1000 &&
        holders.length <= 2000 &&
        field &&
        alias &&
        alias.verified_at &&
        /^4000-[1-9]\d*$/.test(alias.value) &&
        holderByValue.get(alias.value)?.size === 1
      ) {
        try {
          const value = JSON.parse(field.value) as unknown,
            parsed = providerSchema.safeParse(value);
          if (parsed.success && parsed.data.issueId === alias.value)
            provider = {
              fieldDigest: digest(field),
              aliasDigest: digest(alias),
              reference: alias.value,
              value: parsed.data,
            };
        } catch {
          /* malformed provider cache is unknown */
        }
      }
      result.set(row.identity_id, {
        issueId: row.identity_id,
        seriesId: row.series_identity_id,
        seriesTitle: row.series_title,
        identifier: row.issue_identifier,
        title: row.title,
        assetId: row.file_asset_id,
        assetPath: row.path,
        assetSize: row.size_bytes,
        assetMtime: row.mtime,
        assetDevice: row.device_id,
        assetInode: row.inode,
        assetDigest: asset ? digest(asset) : null,
        rootDigest,
        privacyDigest,
        privateSource,
        readable,
        provider,
      });
    }
    return result;
  }
  private frame(
    context: Context,
    kind: ComicCreatorSource,
    placementDigest: string | null = null
  ): Binding {
    return {
      version: 1,
      kind,
      assetDigest: kind === "comicinfo" ? context.assetDigest : null,
      rootDigest: kind === "comicinfo" ? context.rootDigest : null,
      placementDigest,
      fieldDigest: kind === "comicvine" ? (context.provider?.fieldDigest ?? null) : null,
      aliasDigest: kind === "comicvine" ? (context.provider?.aliasDigest ?? null) : null,
      privacyDigest: context.privacyDigest,
      reference:
        kind === "comicinfo" ? "ComicInfo.xml" : (context.provider?.reference ?? "comicvine"),
    };
  }
  private current(context: Context, observation: ComicIssueCreatorObservationsTable) {
    try {
      const binding = bindingSchema.parse(JSON.parse(observation.source_binding));
      if (
        binding.kind !== observation.source_kind ||
        digest(binding) !== observation.source_revision
      )
        return false;
      const expected = this.frame(context, observation.source_kind, binding.placementDigest);
      if (digest(expected) !== observation.source_revision) return false;
      return (
        observation.source_kind !== "comicinfo" ||
        observation.state !== "known" ||
        (context.readable &&
          Boolean(binding.placementDigest) &&
          observation.file_asset_id === context.assetId)
      );
    } catch {
      return false;
    }
  }
  private project(
    context: Context,
    observations: readonly ComicIssueCreatorObservationsTable[],
    labels: readonly ComicIssueCreatorLabelsTable[]
  ): ComicIssueCreatorsDto {
    const credits = new Map<string, ComicCreatorCredit>();
    const sources: ComicIssueCreatorsDto["sources"] = sourceKinds.map((kind) => {
      const observation = observations.find((row) => row.source_kind === kind);
      if (!observation) return { kind, state: "not-observed" };
      if (context.privateSource || !this.current(context, observation))
        return { kind, state: "stale" };
      if (observation.state === "known")
        for (const row of labels.filter((row) => row.source_kind === kind)) {
          if (
            !label.safeParse(row.label).success ||
            comicCreatorLabelKey(row.label) !== row.label_key ||
            !["writer", "penciller"].includes(row.role)
          )
            continue;
          const key = `${row.role}:${row.label_key}`;
          const credit: ComicCreatorCredit = credits.get(key) ?? {
            labelKey: row.label_key,
            label: row.label,
            role: row.role,
            sources: [],
          };
          const binding = bindingSchema.parse(JSON.parse(observation.source_binding));
          credit.sources.push({
            kind,
            reference: binding.reference,
            sourceRevision: observation.source_revision,
            observedAt: observation.observed_at,
            fileAssetId: observation.file_asset_id,
          });
          credits.set(key, credit);
        }
      return { kind, state: observation.state };
    });
    return {
      issueId: context.issueId,
      fileAssetId: context.assetId,
      state: credits.size ? "known" : "unknown",
      credits: [...credits.values()].sort((a, b) =>
        a.role === b.role ? a.label.localeCompare(b.label) : a.role === "writer" ? -1 : 1
      ),
      sources,
      limitations: [...COMIC_CREATOR_LIMITATIONS],
    };
  }
  async read(issueId: string): Promise<ComicIssueCreatorsDto> {
    const context = (await this.contexts([issueId])).get(issueId);
    if (!context) throw new AppError(ErrorCode.NOT_FOUND, "Comic issue not found", 404);
    const observations = await this.db
      .selectFrom("comic_issue_creator_observations")
      .selectAll()
      .where("issue_identity_id", "=", issueId)
      .where(sql<boolean>`length(source_binding)<=32768`)
      .execute();
    const labels = await this.db
      .selectFrom("comic_issue_creator_labels")
      .selectAll()
      .where("issue_identity_id", "=", issueId)
      .where(sql<boolean>`length(label)<=256`)
      .limit(257)
      .execute();
    return this.project(context, observations, labels.length <= 256 ? labels : []);
  }
  async observe(issueId: string, ctx: Fence) {
    await ctx.assertActive();
    ctx.signal.throwIfAborted();
    const before = (await this.contexts([issueId])).get(issueId);
    if (!before) throw new AppError(ErrorCode.NOT_FOUND, "Comic issue not found", 404);
    let local: {
        state: "known" | "empty" | "unreadable" | "unsupported";
        labels: { role: "writer" | "penciller"; label: string }[];
      } = { state: "unsupported", labels: [] },
      placement: Awaited<ReturnType<typeof capturePlacementIdentity>> = null;
    if (before.readable && before.assetPath) {
      try {
        await containPath(
          before.assetPath,
          this.roots().filter((root) => root.kind === "library" && root.domain === "comic")
        );
        placement = await capturePlacementIdentity(before.assetPath);
        if (
          !placement ||
          placement.sizeBytes !== before.assetSize ||
          (before.assetMtime !== null && placement.mtime !== before.assetMtime) ||
          (before.assetDevice !== null && placement.deviceId !== before.assetDevice) ||
          (before.assetInode !== null && placement.inode !== before.assetInode)
        )
          changed();
        local = await readComicCreatorLabels(before.assetPath, ctx.signal);
        if (digest(await capturePlacementIdentity(before.assetPath)) !== digest(placement))
          changed();
      } catch (error) {
        ctx.signal.throwIfAborted();
        if (error instanceof AppError) throw error;
        local = { state: "unreadable", labels: [] };
      }
    }
    const native =
      !before.privateSource && before.provider ? providerSchema.parse(before.provider.value) : null;
    const providerLabels: typeof local.labels = [];
    if (native?.complete)
      for (const credit of native.credits) {
        for (const token of (credit.role ?? "")
          .split(",")
          .map((role) => role.trim().toLowerCase())) {
          const role =
            token === "writer"
              ? "writer"
              : token === "penciler" || token === "penciller"
                ? "penciller"
                : null;
          if (role) providerLabels.push({ role, label: credit.name });
        }
      }
    if (providerLabels.length > 128) providerLabels.length = 0;
    await this.db.transaction().execute(async (trx) => {
      await ctx.assertActive(trx);
      ctx.signal.throwIfAborted();
      const current = (await this.contexts([issueId], trx)).get(issueId);
      if (
        !current ||
        digest({ ...current, provider: current.provider?.fieldDigest ?? null }) !==
          digest({ ...before, provider: before.provider?.fieldDigest ?? null })
      )
        changed();
      if (
        placement &&
        before.assetPath &&
        digest(await capturePlacementIdentity(before.assetPath)) !== digest(placement)
      )
        changed();
      if (placement && before.assetPath)
        await containPath(
          before.assetPath,
          this.roots().filter((root) => root.kind === "library" && root.domain === "comic")
        );
      for (const kind of sourceKinds) {
        const binding = this.frame(
            before,
            kind,
            kind === "comicinfo" && placement ? digest(placement) : null
          ),
          labels = kind === "comicinfo" ? local.labels : providerLabels;
        const state =
          kind === "comicinfo"
            ? local.state
            : !native?.complete
              ? "unsupported"
              : labels.length
                ? "known"
                : native.credits.length
                  ? "unsupported"
                  : "empty";
        await trx
          .insertInto("comic_issue_creator_observations")
          .values({
            issue_identity_id: issueId,
            source_kind: kind,
            file_asset_id: kind === "comicinfo" ? before.assetId : null,
            source_revision: digest(binding),
            source_binding: JSON.stringify(binding),
            state,
            observed_at: nowIso(),
          })
          .onConflict((oc) =>
            oc.columns(["issue_identity_id", "source_kind"]).doUpdateSet({
              file_asset_id: kind === "comicinfo" ? before.assetId : null,
              source_revision: digest(binding),
              source_binding: JSON.stringify(binding),
              state,
              observed_at: nowIso(),
            })
          )
          .execute();
        await trx
          .deleteFrom("comic_issue_creator_labels")
          .where("issue_identity_id", "=", issueId)
          .where("source_kind", "=", kind)
          .execute();
        const unique = new Map(
          labels.map((row) => [`${row.role}:${comicCreatorLabelKey(row.label)}`, row])
        );
        if (unique.size)
          await trx
            .insertInto("comic_issue_creator_labels")
            .values(
              [...unique.values()].map((row) => ({
                issue_identity_id: issueId,
                source_kind: kind,
                role: row.role,
                label: row.label,
                label_key: comicCreatorLabelKey(row.label),
              }))
            )
            .execute();
      }
      await ctx.assertActive(trx);
      ctx.signal.throwIfAborted();
    });
    return this.read(issueId);
  }
  async library(raw: unknown) {
    const input = comicCreatorFilterSchema.parse(raw),
      queryKey = digest([input.labelKey, input.role ?? null]);
    let after = "";
    if (input.cursor) {
      try {
        const cursor = z
          .object({ after: z.uuid(), query: z.literal(queryKey) })
          .strict()
          .parse(JSON.parse(Buffer.from(input.cursor, "base64url").toString()));
        after = cursor.after;
      } catch {
        throw new AppError(ErrorCode.VALIDATION_FAILED, "Invalid creator page", 400);
      }
    }
    let query = this.db
      .selectFrom("comic_issue_creator_labels")
      .select("issue_identity_id")
      .distinct()
      .where("label_key", "=", input.labelKey)
      .where("issue_identity_id", ">", after)
      .orderBy("issue_identity_id")
      .limit(501);
    if (input.role) query = query.where("role", "=", input.role);
    const candidates = await query.execute(),
      ids = candidates.slice(0, 500).map((row) => row.issue_identity_id),
      contexts = await this.contexts(ids);
    const observations = ids.length
      ? await this.db
          .selectFrom("comic_issue_creator_observations")
          .selectAll()
          .where("issue_identity_id", "in", ids)
          .where(sql<boolean>`length(source_binding)<=32768`)
          .limit(1001)
          .execute()
      : [];
    const labels = ids.length
      ? await this.db
          .selectFrom("comic_issue_creator_labels")
          .selectAll()
          .where("issue_identity_id", "in", ids)
          .where("label_key", "=", input.labelKey)
          .where(sql<boolean>`length(label)<=256`)
          .limit(2001)
          .execute()
      : [];
    const obsByIssue = new Map<string, typeof observations>(),
      labelsByIssue = new Map<string, typeof labels>();
    for (const row of observations) {
      const group = obsByIssue.get(row.issue_identity_id) ?? [];
      group.push(row);
      obsByIssue.set(row.issue_identity_id, group);
    }
    for (const row of labels) {
      const group = labelsByIssue.get(row.issue_identity_id) ?? [];
      group.push(row);
      labelsByIssue.set(row.issue_identity_id, group);
    }
    const items: {
      issueId: string;
      seriesId: string;
      seriesTitle: string;
      issueIdentifier: string;
      title: string | null;
      credits: ComicCreatorCredit[];
    }[] = [];
    let scanned = 0,
      last = after;
    for (const id of ids) {
      last = id;
      scanned++;
      const context = contexts.get(id);
      if (!context) continue;
      const view = this.project(context, obsByIssue.get(id) ?? [], labelsByIssue.get(id) ?? []),
        credits = view.credits.filter(
          (credit) =>
            credit.labelKey === input.labelKey && (!input.role || credit.role === input.role)
        );
      if (credits.length)
        items.push({
          issueId: id,
          seriesId: context.seriesId,
          seriesTitle: context.seriesTitle,
          issueIdentifier: context.identifier,
          title: context.title,
          credits,
        });
      if (items.length === 25) break;
    }
    const more = scanned < candidates.length;
    return {
      labelKey: input.labelKey,
      role: input.role ?? null,
      label: items[0]?.credits[0]?.label ?? null,
      items,
      nextCursor: more
        ? Buffer.from(JSON.stringify({ after: last, query: queryKey })).toString("base64url")
        : null,
      scanned,
      coverage: "recorded-observations-only" as const,
      limitations: [...COMIC_CREATOR_LIMITATIONS],
    };
  }
  async indexPage(input: { afterIssueId?: string } & Fence) {
    await input.assertActive();
    input.signal.throwIfAborted();
    const rows = await this.db
      .selectFrom("comic_issues")
      .select("identity_id")
      .where("identity_id", ">", input.afterIssueId ?? "")
      .orderBy("identity_id")
      .limit(11)
      .execute();
    let known = 0,
      unknown = 0;
    for (const row of rows.slice(0, 10)) {
      try {
        const result = await this.observe(row.identity_id, input);
        if (result.state === "known") known++;
        else unknown++;
      } catch (error) {
        input.signal.throwIfAborted();
        if (error instanceof AppError && [404, 409].includes(error.statusCode)) unknown++;
        else throw error;
      }
    }
    return {
      examined: Math.min(rows.length, 10),
      known,
      unknown,
      nextAfterIssueId: rows.length > 10 ? rows[9]!.identity_id : null,
      complete: rows.length <= 10,
    };
  }
}
export function observeCurrentComicIssueCreators(
  db: Db,
  issueId: string,
  input: Fence & { roots: () => readonly RegisteredRoot[] }
) {
  return new ComicIssueCreators(db, input.roots).observe(issueId, input);
}
