import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, sql, type Db } from "@mediarr/database";

export const POSTER_PREFERENCE_KEY = "artwork.posterPreference";
const preference = z.object({ preferDutch: z.boolean() }).strict();
export const posterPreferenceBody = preference.extend({ expectedRevision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const parse = (raw: string | undefined) => { try { return preference.parse(JSON.parse(raw ?? "null")); } catch { return { preferDutch: false }; } };
export async function readPosterPreference(db: Db) {
  const row = await db.selectFrom("app_settings").select("value").where("key", "=", POSTER_PREFERENCE_KEY).executeTakeFirst();
  return { ...parse(row?.value), revision: digest(row?.value ?? null), source: "global-poster-policy" as const,
    language: "nl" as const, fallback: "existing-artwork" as const, manualSelectionFirst: true as const };
}
export async function savePosterPreference(db: Db, input: z.infer<typeof posterPreferenceBody>, authorize: (trx: Db) => Promise<void>) {
  const { expectedRevision, ...config } = posterPreferenceBody.parse(input);
  return db.transaction().execute(async trx => {
    await authorize(trx);
    const row = await trx.selectFrom("app_settings").select("value").where("key", "=", POSTER_PREFERENCE_KEY).executeTakeFirst();
    const changed = () => new AppError(ErrorCode.CONFLICT, "Poster preference changed; refresh before saving.", 409);
    if (digest(row?.value ?? null) !== expectedRevision) throw changed();
    const value = JSON.stringify(config), updated_at = nowIso();
    if (row) {
      const saved = await trx.updateTable("app_settings").set({ value, updated_at }).where("key", "=", POSTER_PREFERENCE_KEY).where("value", "=", row.value).executeTakeFirst();
      if (saved.numUpdatedRows !== 1n) throw changed();
    } else {
      const saved = await trx.insertInto("app_settings").values({ key: POSTER_PREFERENCE_KEY, value, updated_at }).onConflict(c => c.column("key").doNothing()).returning("key").executeTakeFirst();
      if (!saved) throw changed();
    }
    return { ok: true as const };
  });
}

const storedAlternatives = z.object({ version: z.literal(1), namespace: z.enum(["movie", "series"]), providerId: z.string().regex(/^[1-9]\d{0,15}$/),
  posters: z.array(z.object({ id: z.string().max(256), kind: z.literal("poster"), url: z.string().max(2048),
    language: z.string().max(16).nullable().optional(), width: z.number().int().positive().max(20000).optional(), height: z.number().int().positive().max(20000).optional() }).strict()).max(40) }).strict();
export interface PreferredPosterSelection { url: string; displayUrl: string; provider: "tmdb"; language: "nl"; fetchedAt: string }

/** Stored provider facts only: no network, filesystem reads, or URL/title-based language inference.
 * https://developer.themoviedb.org/docs/image-languages — language tags are ISO-639-1, not a country.
 */
export async function preferredPosterSelections(db: Db, ids: readonly string[], now = Date.now()): Promise<Map<string, PreferredPosterSelection>> {
  const out = new Map<string, PreferredPosterSelection>(), policy = await readPosterPreference(db);
  if (!policy.preferDutch) return out;
  const unique = [...new Set(ids)];
  for (let offset = 0; offset < unique.length; offset += 400) {
    const chunk = unique.slice(offset, offset + 400);
    const [fields, aliases, identities] = await Promise.all([
      db.selectFrom("metadata_fields").select(["identity_id", "field", "source_provider", "source_id", "locked", "stale", "fetched_at", "confidence",
        sql<string | null>`case when length(value) <= 65536 then value else null end`.as("value")])
        .where("identity_id", "in", chunk).where("field", "in", ["poster", "posterLanguageAlternatives"]).execute(),
      db.selectFrom("external_aliases").select(["identity_id", "namespace"])
        .select(eb => [eb.fn.countAll<number>().as("alias_count"), eb.fn.min("value").as("value"), eb.fn.min("confidence").as("confidence")])
        .where("identity_id", "in", chunk).where("provider", "=", "tmdb").where("namespace", "in", ["movie", "series"])
        .groupBy(["identity_id", "namespace"]).execute(),
      db.selectFrom("media_identities").select(["id", "kind", sql<number>`case when exists(select 1 from identity_conflicts c where c.provider = 'tmdb' and c.status = 'open'
        and (c.identity_a = media_identities.id or c.identity_b = media_identities.id)) then 1 else 0 end`.as("conflicted")]).where("id", "in", chunk).execute(),
    ]);
    for (const id of chunk) {
      const own = fields.filter(field => field.identity_id === id);
      if (own.some(field => field.field === "poster" && (field.source_provider === "manual" || field.locked === 1))) continue;
      const source = own.find(field => field.field === "posterLanguageAlternatives"), identity = identities.find(item => item.id === id);
      if (!source || source.source_provider !== "tmdb" || source.stale !== 0 || source.confidence < 0.7 || !source.value ||
          !Number.isFinite(Date.parse(source.fetched_at)) || Date.parse(source.fetched_at) > now) continue;
      let parsed: z.infer<typeof storedAlternatives>; try { parsed = storedAlternatives.parse(JSON.parse(source.value)); } catch { continue; }
      if (!identity || identity.kind !== parsed.namespace || Number(identity.conflicted) !== 0) continue;
      const bound = aliases.filter(alias => alias.identity_id === id && alias.namespace === parsed.namespace);
      if (bound.length !== 1 || Number(bound[0]!.alias_count) !== 1 || (bound[0]!.confidence ?? 0) < 0.7 || bound[0]!.value !== parsed.providerId || (source.source_id !== null && source.source_id !== parsed.providerId)) continue;
      const candidate = parsed.posters.find(poster => poster.language === "nl" &&
        !/[\u0000-\u001f\u007f]/.test(poster.id) &&
        /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:jpe?g|png|webp)$/i.test(poster.id) &&
        !poster.id.split("/").some(part => part === "." || part === "..") && poster.url === `https://image.tmdb.org/t/p/original${poster.id}`);
      if (!candidate) continue;
      out.set(id, { url: candidate.url, displayUrl: `/api/v1/artwork/poster/${id}?v=${digest([policy.revision, source.value, source.fetched_at])}`,
        provider: "tmdb", language: "nl", fetchedAt: source.fetched_at });
    }
  }
  return out;
}
