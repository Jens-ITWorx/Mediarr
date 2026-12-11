import { randomUUID } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { nowIso, type Db } from "@mediarr/database";
import { z } from "zod";
import { getLibraryTags, saveLibraryTags } from "./library-tags.js";
import { videoLibraryVisibilityPredicate } from "./videoLibraryFilters.js";

/**
 * FE009 — a small, safe if-then rule engine for newly added movies and series.
 *
 * - Conditions read only facts Mediarr already stores for an item: domain, title, year and the
 *   provider genres. (Original language is not stored, so it is deliberately not offered.)
 * - The only action is "add a library tag", performed through the same reviewed tag path the
 *   item page uses (content-revision CAS inside the representation write fence).
 * - Rules run once per item, after its first metadata enrichment (that is when genres become
 *   known), only for items added after the rule existed, and only within a week of the add. The
 *   evaluation is recorded, so a tag an operator later removes is never put back.
 * - Default: no rules. Preview shows which recently added items a rule WOULD have matched.
 */

export const NEW_ITEM_RULE_LIMIT = 50;
/** Items older than this when first enriched are not "new" any more. */
export const NEW_ITEM_WINDOW_MS = 7 * 24 * 3_600_000;
const PREVIEW_DAYS = 30;
const PREVIEW_SCAN = 500;
const PREVIEW_MATCHES = 50;

const condition = z.discriminatedUnion("field", [
  z.object({ field: z.literal("genre"), op: z.literal("is"), value: z.string().trim().min(1).max(120) }).strict(),
  z.object({ field: z.literal("year"), op: z.enum(["gte", "lte"]), value: z.number().int().min(1870).max(2200) }).strict(),
  z.object({ field: z.literal("title"), op: z.literal("contains"), value: z.string().trim().min(1).max(200) }).strict(),
]);

export const newItemRuleDefinitionSchema = z
  .object({
    domain: z.enum(["movie", "series", "any"]),
    match: z.enum(["all", "any"]),
    conditions: z.array(condition).min(1).max(8),
    action: z.object({ type: z.literal("add-tag"), tagId: z.number().int().positive() }).strict(),
  })
  .strict();

export type NewItemRuleDefinition = z.infer<typeof newItemRuleDefinitionSchema>;

export interface NewItemFacts {
  resourceRef: string;
  domain: "movie" | "series";
  title: string;
  year: number | null;
  genres: string[];
  addedAt: string;
}

/** Pure evaluation; unknown facts (no year, no genres yet) never satisfy a condition. */
export function ruleMatches(rule: NewItemRuleDefinition, item: NewItemFacts): boolean {
  if (rule.domain !== "any" && rule.domain !== item.domain) return false;
  const results = rule.conditions.map((c) => {
    if (c.field === "genre") return item.genres.some((g) => g.toLowerCase() === c.value.toLowerCase());
    if (c.field === "year") return item.year !== null && (c.op === "gte" ? item.year >= c.value : item.year <= c.value);
    return item.title.toLowerCase().includes(c.value.toLowerCase());
  });
  return rule.match === "all" ? results.every(Boolean) : results.some(Boolean);
}

function invalid(): never {
  throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.newItemRules.invalid"), 400);
}

export function parseRuleDefinition(value: unknown): NewItemRuleDefinition {
  const parsed = newItemRuleDefinitionSchema.safeParse(value);
  return parsed.success ? parsed.data : invalid();
}

function parseGenres(value: string | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((g): g is string => typeof g === "string").slice(0, 50) : [];
  } catch {
    return [];
  }
}

async function genresFor(db: Db, ids: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  for (let i = 0; i < ids.length; i += 500) {
    const rows = await db
      .selectFrom("metadata_fields")
      .select(["identity_id", "value"])
      .where("field", "=", "genres")
      .where("identity_id", "in", ids.slice(i, i + 500))
      .execute();
    for (const row of rows) out.set(row.identity_id, parseGenres(row.value));
  }
  return out;
}

export async function readItemFacts(db: Db, resourceRef: string): Promise<NewItemFacts | null> {
  const match = /^(movie|series):([^:]+)$/.exec(resourceRef);
  if (!match) return null;
  const domain = match[1] as "movie" | "series";
  const row = await db
    .selectFrom(domain === "movie" ? "movies" : "series")
    .select(["identity_id", "title", "year", "added_at"])
    .where("identity_id", "=", match[2]!)
    .executeTakeFirst();
  if (!row) return null;
  const genres = (await genresFor(db, [row.identity_id])).get(row.identity_id) ?? [];
  return { resourceRef, domain, title: row.title, year: row.year, genres, addedAt: row.added_at };
}

/** Which recently added items (last 30 days) this rule would have matched. Read-only. */
export async function previewNewItemRule(db: Db, rule: NewItemRuleDefinition, adult: boolean) {
  const since = new Date(Date.now() - PREVIEW_DAYS * 24 * 3_600_000).toISOString();
  const domains = rule.domain === "any" ? (["movie", "series"] as const) : ([rule.domain] as const);
  const items: NewItemFacts[] = [];
  for (const domain of domains) {
    const rows = await db
      .selectFrom(domain === "movie" ? "movies" : "series")
      .select(["identity_id", "title", "year", "added_at"])
      .where("added_at", ">=", since)
      .where(videoLibraryVisibilityPredicate(domain, adult))
      .orderBy("added_at", "desc")
      .limit(PREVIEW_SCAN)
      .execute();
    const genres = await genresFor(db, rows.map((r) => r.identity_id));
    for (const r of rows)
      items.push({ resourceRef: `${domain}:${r.identity_id}`, domain, title: r.title, year: r.year,
        genres: genres.get(r.identity_id) ?? [], addedAt: r.added_at });
  }
  items.sort((a, b) => b.addedAt.localeCompare(a.addedAt));
  const matches = items.filter((item) => ruleMatches(rule, item));
  return {
    days: PREVIEW_DAYS,
    evaluated: items.length,
    withoutGenres: items.filter((i) => i.genres.length === 0).length,
    matched: matches.length,
    matches: matches.slice(0, PREVIEW_MATCHES),
  };
}

export async function assertTagExists(db: Db, tagId: number): Promise<void> {
  const tag = await db.selectFrom("compat_tags").select("id").where("id", "=", tagId).executeTakeFirst();
  if (!tag) throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.newItemRules.tagMissing"), 409);
}

export async function listNewItemRules(db: Db) {
  const rules = await db.selectFrom("new_item_rules").selectAll().orderBy("created_at").execute();
  const applications = await db
    .selectFrom("new_item_rule_applications")
    .selectAll()
    .where("outcome", "!=", "no_match")
    .orderBy("evaluated_at", "desc")
    .limit(50)
    .execute();
  return {
    rules: rules.map((r) => ({
      id: r.id,
      name: r.name,
      enabled: r.enabled === 1,
      definition: JSON.parse(r.definition) as NewItemRuleDefinition,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })),
    applications: applications.map((a) => ({
      ruleId: a.rule_id,
      resourceRef: a.resource_ref,
      outcome: a.outcome,
      detail: a.detail,
      evaluatedAt: a.evaluated_at,
    })),
  };
}

export async function createNewItemRule(trx: Db, input: { name: string; enabled: boolean; definition: NewItemRuleDefinition }) {
  const count = await trx.selectFrom("new_item_rules").select((eb) => eb.fn.countAll<number>().as("n")).executeTakeFirstOrThrow();
  if (Number(count.n) >= NEW_ITEM_RULE_LIMIT)
    throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.newItemRules.limit"), 409);
  await assertTagExists(trx, input.definition.action.tagId);
  const id = randomUUID();
  const now = nowIso();
  await trx
    .insertInto("new_item_rules")
    .values({ id, name: input.name, enabled: input.enabled ? 1 : 0, definition: JSON.stringify(input.definition), created_at: now, updated_at: now })
    .execute();
  return { id };
}

export async function updateNewItemRule(trx: Db, id: string, input: { name: string; enabled: boolean; definition: NewItemRuleDefinition }) {
  await assertTagExists(trx, input.definition.action.tagId);
  const updated = await trx
    .updateTable("new_item_rules")
    .set({ name: input.name, enabled: input.enabled ? 1 : 0, definition: JSON.stringify(input.definition), updated_at: nowIso() })
    .where("id", "=", id)
    .executeTakeFirst();
  if (Number(updated.numUpdatedRows) === 0)
    throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.newItemRules.notFound"), 404);
  return { id };
}

export async function deleteNewItemRule(trx: Db, id: string) {
  const deleted = await trx.deleteFrom("new_item_rules").where("id", "=", id).executeTakeFirst();
  if (Number(deleted.numDeletedRows) === 0)
    throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.newItemRules.notFound"), 404);
  await trx.deleteFrom("new_item_rule_applications").where("rule_id", "=", id).execute();
  return { id, deleted: true };
}

/** True when an enriched item could still be touched by a rule; keeps the enrich job cheap. */
export async function newItemRulesMayApply(db: Db, resourceRef: string): Promise<boolean> {
  const facts = await readItemFacts(db, resourceRef);
  if (!facts || Date.now() - Date.parse(facts.addedAt) > NEW_ITEM_WINDOW_MS) return false;
  const rule = await db
    .selectFrom("new_item_rules")
    .select("id")
    .where("enabled", "=", 1)
    .where("created_at", "<=", facts.addedAt)
    .executeTakeFirst();
  return Boolean(rule);
}

/**
 * Evaluates every enabled rule once for one new item and applies matching "add tag" actions
 * through the reviewed tag path. Runs inside the DB_MUTATE-classified rule job.
 */
export async function applyNewItemRules(db: Db, resourceRef: string) {
  const facts = await readItemFacts(db, resourceRef);
  if (!facts) return { evaluated: 0, applied: 0 };
  if (Date.now() - Date.parse(facts.addedAt) > NEW_ITEM_WINDOW_MS) return { evaluated: 0, applied: 0 };
  const rules = await db
    .selectFrom("new_item_rules")
    .selectAll()
    .where("enabled", "=", 1)
    .where("created_at", "<=", facts.addedAt)
    .orderBy("created_at")
    .execute();
  let evaluated = 0;
  let applied = 0;
  for (const row of rules) {
    const done = await db
      .selectFrom("new_item_rule_applications")
      .select("id")
      .where("rule_id", "=", row.id)
      .where("resource_ref", "=", resourceRef)
      .executeTakeFirst();
    if (done) continue;
    const parsed = newItemRuleDefinitionSchema.safeParse(JSON.parse(row.definition) as unknown);
    let outcome: "applied" | "already_set" | "no_match" | "failed" = "no_match";
    let detail: string | null = null;
    if (!parsed.success) {
      outcome = "failed";
      detail = "invalid stored rule";
    } else if (ruleMatches(parsed.data, facts)) {
      try {
        const current = await getLibraryTags(db, facts.domain, resourceRef.slice(facts.domain.length + 1));
        const tagId = parsed.data.action.tagId;
        if (!current.catalog.some((tag) => tag.id === tagId)) {
          outcome = "failed";
          detail = "tag no longer exists";
        } else if (current.selectedTagIds.includes(tagId)) outcome = "already_set";
        else {
          await saveLibraryTags(db, facts.domain, current.identityId, current.revision, [...current.selectedTagIds, tagId]);
          outcome = "applied";
          applied++;
        }
        detail ??= current.catalog.find((tag) => tag.id === tagId)?.label ?? null;
      } catch (error) {
        outcome = "failed";
        detail = error instanceof Error ? error.message.slice(0, 200) : "tag change failed";
      }
    }
    evaluated++;
    await db
      .insertInto("new_item_rule_applications")
      .values({ id: randomUUID(), rule_id: row.id, resource_ref: resourceRef, outcome, detail, evaluated_at: nowIso() })
      .onConflict((c) => c.columns(["rule_id", "resource_ref"]).doNothing())
      .execute();
  }
  return { evaluated, applied };
}
