import {
  AppError,
  ErrorCode,
  RELEASE_RESTRICTION_LIMIT,
  RELEASE_RESTRICTION_TITLE_LIMIT,
  releaseRestrictionSpecSchema,
  type ReleaseRestrictionDto,
  type ReleaseRestrictionSpec,
} from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  params,
  requestSchema_8a17663d70,
  requestSchema_ff2454205b,
  version,
} from "@mediarr/contracts/requests/releaseRestrictions";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { EventLog } from "@mediarr/jobs";
import {
  ReleaseRestrictionRepository,
  evaluateReleaseRestrictions,
  validateReleaseRestrictionSpec,
  withReleaseRestrictionWrite,
} from "@mediarr/release-engine";
import type { FastifyInstance } from "fastify";
import { createHash } from "node:crypto";
import { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";
import { privacyScope } from "../services/adultScope.js";
import { readRuleRejections } from "../services/restrictionRejections.js";

const base = "/policy/release-restrictions";

/** Bounded catalog plus unique current movie/series title usage, never resource IDs or title names. */
export async function readRestrictionTagScopes(db: Db) {
  const read = async (trx: Db) => {
    const catalog = await trx.selectFrom("compat_tags").select(["id", "label"]).orderBy("label").orderBy("id").limit(1001).execute();
    const tags = catalog.slice(0, 1000);
    const counts = new Map<number, number>();
    for (let start = 0; start < tags.length; start += 900) {
      const ids = tags.slice(start, start + 900).map(tag => tag.id);
      // Canonical tag assignment currently supports movie and series roots only. Joining actual
      // title rows excludes orphan, private Adult and unsupported resource-ref prefixes.
      const movies = await trx.selectFrom("resource_tags as rt")
        .innerJoin("movies as title", join => join.on(sql<boolean>`rt.resource_ref = ('movie:' || title.identity_id)`))
        .select("rt.tag_id").select(({ fn }) => fn.count<string>("rt.resource_ref").distinct().as("titles"))
        .where("rt.tag_id", "in", ids).groupBy("rt.tag_id").execute();
      const series = await trx.selectFrom("resource_tags as rt")
        .innerJoin("series as title", join => join.on(sql<boolean>`rt.resource_ref = ('series:' || title.identity_id)`))
        .select("rt.tag_id").select(({ fn }) => fn.count<string>("rt.resource_ref").distinct().as("titles"))
        .where("rt.tag_id", "in", ids).groupBy("rt.tag_id").execute();
      for (const row of [...movies, ...series]) counts.set(row.tag_id, (counts.get(row.tag_id) ?? 0) + Number(row.titles));
    }
    return { tags: tags.map(tag => ({ ...tag, titleCount: counts.get(tag.id) ?? 0 })), tagsTruncated: catalog.length > 1000 };
  };
  if (db.isTransaction) return read(db);
  const transaction = db.transaction();
  return (isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction).execute(read);
}

function conflict(): never {
  throw new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.restriction_changed_or_was_removed_652e2a2e01"),
    409
  );
}
function validSpec(value: unknown): ReleaseRestrictionSpec {
  try {
    return validateReleaseRestrictionSpec(value);
  } catch (error) {
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      error instanceof Error ? error.message : "Invalid restriction",
      400
    );
  }
}

export function registerReleaseRestrictionRoutes(
  app: FastifyInstance,
  db: Db,
  runtime: Runtime
): void {
  app.get(
    base,
    {
      schema: {
        tags: ["policy"],
        querystring: requestSchema_ff2454205b,
      },
    },
    async (req) => {
      const { offset } = req.query as { offset: number };
      const transaction = db.transaction();
      return (
        isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
      ).execute(async (trx) => {
        const repo = new ReleaseRestrictionRepository(trx);
        const [rules, count] = await Promise.all([
          repo.list(RELEASE_RESTRICTION_LIMIT, offset),
          trx
            .selectFrom("release_restrictions")
            .select(({ fn }) => fn.countAll<number>().as("count"))
            .executeTakeFirstOrThrow(),
        ]);
        // Cache each distinct binding per page, not one query per rule sharing that scope.
        const bindings = new Map<string, Promise<boolean>>();
        for (const rule of rules) {
          if (!rule.spec || !rule.scope) {
            rule.bindingStatus = "invalid";
            continue;
          }
          const key = JSON.stringify(rule.scope);
          if (!bindings.has(key)) bindings.set(key, repo.scopeBindingExists(rule.scope));
          rule.bindingStatus = (await bindings.get(key)!) ? "valid" : "missing";
        }
        const total = Number(count.count);
        return {
          rules,
          coverage: "indexed" as const,
          limit: RELEASE_RESTRICTION_LIMIT,
          total,
          nextOffset: offset + rules.length < total ? offset + rules.length : null,
        };
      });
    }
  );
  app.get(`${base}/scopes`, { schema: { tags: ["policy"] } }, () => readRestrictionTagScopes(db));
  // ST036: releases this rule turned away in the last 30 days, from the persisted decisions.
  app.get(`${base}/:id/recent-rejections`, { schema: { tags: ["policy"], params } }, async (req) => {
    const { id } = req.params as { id: string };
    return readRuleRejections(db, id, { hidePrivate: !(await privacyScope(req, db)).adult });
  });
  app.post(
    `${base}/test`,
    {
      schema: {
        tags: ["policy"],
        body: z.strictObject({
          spec: releaseRestrictionSpecSchema,
          title: z.string().min(1).max(RELEASE_RESTRICTION_TITLE_LIMIT),
        }),
      },
    },
    async (req) => {
      const body = req.body as { spec: ReleaseRestrictionSpec; title: string };
      const spec = validSpec(body.spec);
      return {
        disabled: !spec.enabled,
        evaluation: evaluateReleaseRestrictions(body.title, [
          {
            id: "draft",
            name: spec.name,
            version: 1,
            configurationDigest: createHash("sha256").update(JSON.stringify(spec)).digest("hex"),
            spec,
          },
        ]),
      };
    }
  );
  async function mutate(
    action: "created" | "updated" | "deleted",
    edit: (repo: ReleaseRestrictionRepository) => Promise<ReleaseRestrictionDto>
  ) {
    const grant = await runtime.mutationGuard.authorize(`release.restriction.${action}`, "mutate");
    if (!grant.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, grant.reason, 403);
    const result = await withReleaseRestrictionWrite(db, async (trx) => {
      const rule = await edit(new ReleaseRestrictionRepository(trx));
      const event = await new EventLog(trx).append(`release.restriction.${action}`, {
        payload: { id: rule.id, version: rule.version },
      });
      return { rule, event };
    });
    // Audit and configuration commit together. Config events have no notification mapping;
    // publish to Activity SSE only after commit, never broadcast a rolled-back edit.
    runtime.events.live.emit("event", result.event);
    return result.rule;
  }
  async function checkBinding(repo: ReleaseRestrictionRepository, spec: ReleaseRestrictionSpec) {
    if (!(await repo.scopeBindingExists(spec.scope)))
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.restriction_scope_no_longer_exists_3b1c1b3ed2"),
        400
      );
  }
  app.post(
    base,
    { schema: { tags: ["policy"], body: z.strictObject({ spec: releaseRestrictionSpecSchema }) } },
    async (req, reply) => {
      requireAdmin(req);
      const spec = validSpec((req.body as { spec: ReleaseRestrictionSpec }).spec);
      const rule = await mutate("created", async (repo) => {
        await checkBinding(repo, spec);
        return repo.create(spec);
      });
      reply.code(201);
      return { rule };
    }
  );
  app.put(
    `${base}/:id`,
    {
      schema: {
        tags: ["policy"],
        params,
        body: z.strictObject({ expectedVersion: version, spec: releaseRestrictionSpecSchema }),
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const body = req.body as { expectedVersion: number; spec: ReleaseRestrictionSpec };
      const spec = validSpec(body.spec);
      const rule = await mutate("updated", async (repo) => {
        await checkBinding(repo, spec);
        return (await repo.update(id, body.expectedVersion, spec)) ?? conflict();
      });
      return { rule };
    }
  );
  app.delete(
    `${base}/:id`,
    {
      schema: {
        tags: ["policy"],
        params,
        // Removal does not increment the revision; the final portable value remains recoverable.
        body: requestSchema_8a17663d70,
      },
    },
    async (req) => {
      requireAdmin(req);
      const { id } = req.params as { id: string };
      const { expectedVersion } = req.body as { expectedVersion: number };
      await mutate("deleted", async (repo) => {
        const rule = await repo.get(id);
        if (!rule || !(await repo.remove(id, expectedVersion))) conflict();
        return rule;
      });
      return { ok: true };
    }
  );
}
