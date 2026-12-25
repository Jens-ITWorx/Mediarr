import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  fields,
  putStudioDelayProfilesActiveBodySchema,
  postStudioDelayProfilesBodySchema,
  revisionBody,
  tagProfileRulesBody,
} from "@mediarr/contracts/requests/delayProfiles";
import { nowIso, type Db } from "@mediarr/database";
import {
  parseDelayScopeColumn,
  parseTagProfileRules,
  TAG_PROFILE_RULES_SETTING,
} from "@mediarr/release-engine";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { createHash, randomUUID } from "node:crypto";
import type { z } from "zod";
import { requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";
import { beginConfigRestorePoint } from "../services/configRestorePoints.js";

const GUARD = "delay.profiles.revision";
const ACTIVE = "delay.activeProfileId";

async function snapshot(db: Db, tokenOverride?: string) {
  const rows = await db
    .selectFrom("delay_profiles")
    .selectAll()
    .orderBy("created_at")
    .orderBy("id")
    .execute();
  const settings = await db
    .selectFrom("app_settings")
    .select(["key", "value"])
    .where("key", "in", [ACTIVE, GUARD, TAG_PROFILE_RULES_SETTING])
    .execute();
  const active = settings.find((s) => s.key === ACTIVE)?.value ?? null;
  const tagRules = parseTagProfileRules(settings.find((s) => s.key === TAG_PROFILE_RULES_SETTING)?.value);
  const token = tokenOverride ?? settings.find((s) => s.key === GUARD)?.value ?? "initial";
  const revision = createHash("sha256")
    .update(JSON.stringify({ rows, active, token, ...(tagRules.length ? { tagRules } : {}) }))
    .digest("hex");
  return {
    profiles: rows.map((row) => ({
      id: row.id,
      name: row.name,
      preferredProtocol: row.preferred_protocol,
      torrentDelayMinutes: row.torrent_delay_minutes,
      usenetDelayMinutes: row.usenet_delay_minutes,
      bypassAboveFormatScore: row.bypass_above_format_score,
      bypassIfHighestQuality: row.bypass_if_highest_quality === 1,
      // ST040: null = applies everywhere (no domain / no tag restriction)
      mediaDomains: parseDelayScopeColumn(row.media_domains, "domains"),
      tagIds: parseDelayScopeColumn(row.tag_ids, "tags"),
    })),
    activeProfileId: active ?? rows[0]?.id ?? null,
    /** Automatic tags: items using the quality profile count as carrying the tag. */
    tagRules,
    revision,
  };
}

/** Stored form: sorted unique JSON array, or null when the list is empty (applies everywhere). */
function scopeColumn<T extends string | number>(
  values: readonly T[] | null | undefined
): string | null {
  if (!values || values.length === 0) return null;
  return JSON.stringify([...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
}

const isScoped = (profile: {
  mediaDomains: readonly unknown[] | null;
  tagIds: readonly unknown[] | null;
}) => (profile.mediaDomains?.length ?? 0) > 0 || (profile.tagIds?.length ?? 0) > 0;

function conflict(message = "Delay profiles changed; reload before saving"): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}

/** All API/migration writers serialize through the same row before reading profile state. */
export function registerDelayProfileRoutes(app: FastifyInstance, db: Db, runtime: Runtime): void {
  async function mutate(
    req: FastifyRequest,
    expected: string,
    action: string,
    edit: (
      trx: Db,
      current: Awaited<ReturnType<typeof snapshot>>
    ) => Promise<{ createdId?: string; wake?: boolean }>
  ) {
    requireAdmin(req);
    const grant = await runtime.mutationGuard.authorize(`delay.profile.${action}`, "mutate");
    if (!grant.allowed) throw new AppError(ErrorCode.EFFECT_DENIED, grant.reason, 403);
    const result = await db.transaction().execute(async (trx) => {
      await trx
        .insertInto("app_settings")
        .values({ key: GUARD, value: "initial", updated_at: nowIso() })
        .onConflict((oc) => oc.column("key").doNothing())
        .execute();
      const token = await trx
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", GUARD)
        .executeTakeFirstOrThrow();
      const claimed = await trx
        .updateTable("app_settings")
        .set({ value: randomUUID(), updated_at: nowIso() })
        .where("key", "=", GUARD)
        .where("value", "=", token.value)
        .executeTakeFirst();
      if (Number(claimed.numUpdatedRows) !== 1) conflict();
      const current = await snapshot(trx, token.value);
      if (current.revision !== expected) conflict();
      const finishPoint = await beginConfigRestorePoint(trx, {
        operation: `delay.profile.${action}`,
        selection: [
          { table: "delay_profiles", all: true },
          { table: "app_settings", ids: [ACTIVE, TAG_PROFILE_RULES_SETTING] },
        ],
      });
      const change = await edit(trx, current);
      await finishPoint();
      if (change.wake)
        await trx
          .updateTable("acquisition_delays")
          .set({
            next_at: nowIso(),
            updated_at: nowIso(),
            reason: "delay policy changed; reconsideration scheduled",
          })
          .where("state", "=", "pending")
          .execute();
      return {
        ...(await snapshot(trx)),
        ...(change.createdId ? { createdId: change.createdId } : {}),
      };
    });
    await runtime.events.append(`delay.profile.${action}`, {
      payload: { revision: result.revision, activeProfileId: result.activeProfileId },
    });
    return result;
  }
  const uniqueName = (
    profiles: Awaited<ReturnType<typeof snapshot>>["profiles"],
    name: string,
    id?: string
  ) => {
    if (profiles.some((p) => p.id !== id && p.name.trim().toLowerCase() === name.toLowerCase()))
      conflict("A delay profile with this name already exists");
  };
  app.get("/studio/delay-profiles", { schema: { tags: ["studio"] } }, async () => snapshot(db));
  app.post(
    "/studio/delay-profiles",
    {
      schema: {
        tags: ["studio"],
        body: revisionBody.extend({
          name: fields.shape.name,
          cloneId: postStudioDelayProfilesBodySchema,
        }),
      },
    },
    async (req, reply) => {
      const body = req.body as { name: string; cloneId?: string; expectedRevision: string };
      const result = await mutate(req, body.expectedRevision, "created", async (trx, current) => {
        uniqueName(current.profiles, body.name);
        const clone = body.cloneId ? current.profiles.find((p) => p.id === body.cloneId) : null;
        if (body.cloneId && !clone)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.source_delay_profile_not_found_782b59b51a"),
            404
          );
        const id = randomUUID();
        // Preserve the current implicit default explicitly before adding a same-timestamp row.
        if (current.activeProfileId)
          await trx
            .insertInto("app_settings")
            .values({ key: ACTIVE, value: current.activeProfileId, updated_at: nowIso() })
            .onConflict((oc) => oc.column("key").doNothing())
            .execute();
        await trx
          .insertInto("delay_profiles")
          .values({
            id,
            name: body.name,
            preferred_protocol: clone?.preferredProtocol ?? "either",
            torrent_delay_minutes: clone?.torrentDelayMinutes ?? 0,
            usenet_delay_minutes: clone?.usenetDelayMinutes ?? 0,
            bypass_above_format_score: clone?.bypassAboveFormatScore ?? null,
            bypass_if_highest_quality: clone?.bypassIfHighestQuality ? 1 : 0,
            created_at: nowIso(),
            media_domains: scopeColumn(clone?.mediaDomains),
            tag_ids: scopeColumn(clone?.tagIds),
          })
          .execute();
        return { createdId: id };
      });
      reply.code(201);
      return result;
    }
  );
  app.put(
    "/studio/delay-profiles/active",
    {
      schema: {
        tags: ["studio"],
        body: revisionBody.extend({ profileId: putStudioDelayProfilesActiveBodySchema }),
      },
    },
    async (req) => {
      const body = req.body as { profileId: string; expectedRevision: string };
      return mutate(req, body.expectedRevision, "activated", async (trx, current) => {
        const target = current.profiles.find((p) => p.id === body.profileId);
        if (!target)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.delay_profile_not_found_cb5309840d"),
            404
          );
        // ST040: the global default applies everywhere; a scoped profile cannot be it.
        if (isScoped(target))
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.delayProfile.scopedDefault"),
            409
          );
        await trx
          .insertInto("app_settings")
          .values({ key: ACTIVE, value: body.profileId, updated_at: nowIso() })
          .onConflict((oc) =>
            oc.column("key").doUpdateSet({ value: body.profileId, updated_at: nowIso() })
          )
          .execute();
        return { wake: current.activeProfileId !== body.profileId };
      });
    }
  );
  app.put(
    "/studio/delay-profiles/:id",
    { schema: { tags: ["studio"], body: fields.extend(revisionBody.shape) } },
    async (req) => {
      const { id } = req.params as { id: string };
      const body = req.body as z.infer<typeof fields> & { expectedRevision: string };
      return mutate(req, body.expectedRevision, "updated", async (trx, current) => {
        const existing = current.profiles.find((p) => p.id === id);
        if (!existing)
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.delay_profile_not_found_cb5309840d"),
            404
          );
        uniqueName(current.profiles, body.name, id);
        // ST040: omitted scope keeps the stored one; null or [] means "applies everywhere".
        const mediaDomains =
          body.mediaDomains === undefined ? existing.mediaDomains : body.mediaDomains;
        const tagIds = body.tagIds === undefined ? existing.tagIds : body.tagIds;
        const scoped = isScoped({ mediaDomains, tagIds });
        if (scoped && current.activeProfileId === id)
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.delayProfile.defaultUnscoped"),
            409
          );
        if (body.tagIds?.length) {
          const wanted = [...new Set(body.tagIds)];
          const known = await trx
            .selectFrom("compat_tags")
            .select("id")
            .where("id", "in", wanted)
            .execute();
          if (known.length !== wanted.length)
            throw new AppError(
              ErrorCode.NOT_FOUND,
              applicationMessage("apiMessage.delayProfile.tagsMissing"),
              404
            );
        }
        // Editing the implicit default makes it Mediarr's own: pin it as the active profile, so the
        // scheduled donor source sync (which never overwrites an explicit active profile) cannot
        // put the donor's values back over this edit.
        if (current.activeProfileId === id)
          await trx
            .insertInto("app_settings")
            .values({ key: ACTIVE, value: id, updated_at: nowIso() })
            .onConflict((oc) => oc.column("key").doNothing())
            .execute();
        await trx
          .updateTable("delay_profiles")
          .set({
            name: body.name,
            preferred_protocol: body.preferredProtocol,
            torrent_delay_minutes: body.torrentDelayMinutes,
            usenet_delay_minutes: body.usenetDelayMinutes,
            bypass_above_format_score: body.bypassAboveFormatScore,
            ...(body.bypassIfHighestQuality === undefined
              ? {}
              : { bypass_if_highest_quality: body.bypassIfHighestQuality ? 1 : 0 }),
            media_domains: scopeColumn(mediaDomains),
            tag_ids: scopeColumn(tagIds),
          })
          .where("id", "=", id)
          .execute();
        // Waiting items reconsider when the default changes or a scoped profile may now apply.
        return { wake: current.activeProfileId === id || scoped || isScoped(existing) };
      });
    }
  );
  app.delete(
    "/studio/delay-profiles/:id",
    { schema: { tags: ["studio"], body: revisionBody } },
    async (req) => {
      const { id } = req.params as { id: string };
      const { expectedRevision } = req.body as { expectedRevision: string };
      return mutate(req, expectedRevision, "deleted", async (trx, current) => {
        if (!current.profiles.some((p) => p.id === id))
          throw new AppError(
            ErrorCode.NOT_FOUND,
            applicationMessage("apiMessage.delay_profile_not_found_cb5309840d"),
            404
          );
        if (current.profiles.length <= 1) conflict("The last delay profile cannot be deleted");
        if (current.activeProfileId === id)
          conflict("Select another active profile before deleting this profile");
        await trx.deleteFrom("delay_profiles").where("id", "=", id).execute();
        return {};
      });
    }
  );
  app.put(
    "/studio/delay-profiles/tag-rules",
    { schema: { tags: ["studio"], body: tagProfileRulesBody } },
    async (req) => {
      const body = req.body as z.infer<typeof tagProfileRulesBody>;
      return mutate(req, body.expectedRevision, "tag-rules", async (trx) => {
        const rules = parseTagProfileRules(JSON.stringify(body.rules));
        const tagIds = [...new Set(rules.map((rule) => rule.tagId))];
        const profileIds = [...new Set(rules.map((rule) => rule.qualityProfileId))];
        const tags = tagIds.length
          ? await trx.selectFrom("compat_tags").select("id").where("id", "in", tagIds).execute() : [];
        const profiles = profileIds.length
          ? await trx.selectFrom("quality_profiles").select("id").where("id", "in", profileIds).execute() : [];
        if (tags.length !== tagIds.length) conflict("A tag of these rules no longer exists");
        if (profiles.length !== profileIds.length) conflict("A quality profile of these rules no longer exists");
        if (rules.length)
          await trx
            .insertInto("app_settings")
            .values({ key: TAG_PROFILE_RULES_SETTING, value: JSON.stringify(rules), updated_at: nowIso() })
            .onConflict((oc) => oc.column("key").doUpdateSet({ value: JSON.stringify(rules), updated_at: nowIso() }))
            .execute();
        else await trx.deleteFrom("app_settings").where("key", "=", TAG_PROFILE_RULES_SETTING).execute();
        // Waiting items may now match (or stop matching) a scoped profile.
        return { wake: true };
      });
    }
  );
}
