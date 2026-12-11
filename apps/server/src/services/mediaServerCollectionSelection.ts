import { createHash } from "node:crypto";
import { z } from "zod";
import { isPostgresDb, type Db } from "@mediarr/database";
import type { NativeCollectionItem } from "@mediarr/integrations";

export const mediaServerCollectionSourceSchema = z.object({ sourceKind: z.enum(["collection", "tag"]), sourceId: z.string().min(1).max(128), domain: z.enum(["movie", "series"]), libraryId: z.string().min(1).max(128) }).strict()
  .refine(value => value.sourceKind === "collection" ? z.uuid().safeParse(value.sourceId).success : /^[1-9]\d{0,14}$/.test(value.sourceId) && Number.isSafeInteger(Number(value.sourceId)), { message: "Choose a current registered collection or tag" });
export type MediaServerCollectionSource = z.infer<typeof mediaServerCollectionSourceSchema>;
export const mediaCollectionDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export interface MediaServerCollectionMember { identityId: string; title: string; tmdbId: string }
export async function readMediaServerCollectionSource(db: Db, input: MediaServerCollectionSource) {
  const source = mediaServerCollectionSourceSchema.parse(input), reasons = new Set<string>();
  let title = "", sourceEvidence: unknown = null, ids: string[] = [];
  if (source.sourceKind === "collection") {
    let query = db.selectFrom("media_collections").select(["identity_id", "revision", "domain", "title", "updated_at", "deleted_at"]).where("identity_id", "=", source.sourceId);
    if (db.isTransaction && isPostgresDb(db)) query = query.forShare().noWait();
    const row = await query.executeTakeFirst();
    if (!row || row.deleted_at !== null || row.domain !== source.domain) reasons.add("source-unavailable");
    const members = row ? await db.selectFrom("media_collection_members").select(["id", "member_identity_id", "resource_ref", "position", "updated_at"])
      .where("collection_identity_id", "=", row.identity_id).orderBy("position").orderBy("id").limit(101).execute() : [];
    if (members.length > 100) reasons.add("source-member-limit");
    for (const member of members) {
      if (!member.member_identity_id || member.resource_ref !== `${source.domain}:${member.member_identity_id}` || !z.uuid().safeParse(member.member_identity_id).success) reasons.add("source-private-or-unresolved");
      else ids.push(member.member_identity_id);
    }
    title = row?.title ?? ""; sourceEvidence = { row, members };
  } else {
    let query = db.selectFrom("compat_tags").select(["id", "label", "created_at"]).where("id", "=", Number(source.sourceId));
    if (db.isTransaction && isPostgresDb(db)) query = query.forShare().noWait();
    const row = await query.executeTakeFirst();
    if (!row) reasons.add("source-unavailable");
    const members = row ? await db.selectFrom("resource_tags").select(["resource_ref", "created_at"]).where("tag_id", "=", row.id).orderBy("resource_ref").limit(101).execute() : [];
    if (members.length > 100) reasons.add("source-member-limit");
    for (const member of members) {
      const match = /^(movie|series):(.+)$/.exec(member.resource_ref);
      if (!match || !z.uuid().safeParse(match[2]).success) reasons.add("source-private-or-unresolved");
      else if (match[1] === source.domain) ids.push(match[2]!);
    }
    title = row?.label ?? ""; sourceEvidence = { row, members };
  }
  if (!ids.length) reasons.add("source-empty");
  if (new Set(ids).size !== ids.length || ids.length > 100) reasons.add("source-members-ambiguous");
  ids = [...new Set(ids)].sort();
  const table = source.domain === "movie" ? "movies" : "series";
  const entities = ids.length ? await db.selectFrom(table).innerJoin("media_identities as mi", "mi.id", `${table}.identity_id`)
    .select(["mi.id", "mi.kind", `${table}.title`]).where("mi.id", "in", ids).orderBy("mi.id").execute() : [];
  const aliases = ids.length ? await db.selectFrom("external_aliases").select(["id", "identity_id", "value", "verified_at", "confidence"])
    .where("identity_id", "in", ids).where("provider", "=", "tmdb").where("namespace", "=", source.domain).orderBy("id").limit(201).execute() : [];
  const values = [...new Set(aliases.map(alias => alias.value))];
  const holders = values.length ? await db.selectFrom("external_aliases").select(["identity_id", "value"]).where("provider", "=", "tmdb").where("namespace", "=", source.domain)
    .where("value", "in", values).orderBy("identity_id").limit(201).execute() : [];
  const conflicts = values.length ? await db.selectFrom("identity_conflicts").select(["id", "value", "identity_a", "identity_b", "detected_at"])
    .where("provider", "=", "tmdb").where("namespace", "=", source.domain).where("status", "=", "open").where("value", "in", values)
    .orderBy("id").limit(201).execute() : [];
  if (conflicts.length) reasons.add("source-identity-conflict");
  if (aliases.length > 200 || holders.length > 200) reasons.add("source-provider-identity-unverified");
  const items: MediaServerCollectionMember[] = [];
  for (const id of ids) {
    const entity = entities.find(value => value.id === id), bound = aliases.filter(value => value.identity_id === id), alias = bound[0];
    if (!entity || entity.kind !== source.domain) { reasons.add("source-private-or-unresolved"); continue; }
    // Confidence is provider-result provenance, not a shared canonical-assignment threshold.
    // Require its recorded verification, unique current ownership and no unresolved graph conflict.
    if (bound.length !== 1 || !alias || !alias.verified_at || !/^[1-9]\d{0,14}$/.test(alias.value) || !Number.isSafeInteger(Number(alias.value)) ||
        holders.filter(value => value.value === alias.value).length !== 1) { reasons.add("source-provider-identity-unverified"); continue; }
    if (conflicts.some(conflict => conflict.value === alias.value)) continue;
    if (!entity.title || entity.title.length > 512 || /[\u0000-\u001f\u007f]/.test(entity.title)) { reasons.add("source-unavailable"); continue; }
    items.push({ identityId: id, title: entity.title, tmdbId: alias.value });
  }
  if (!title || title.length > 300 || /[\u0000-\u001f\u007f]/.test(title)) reasons.add("source-unavailable");
  return { source, title, items, sourceRevision: mediaCollectionDigest({ source, sourceEvidence, entities, aliases, holders, conflicts }), reasonCodes: [...reasons].sort() };
}
export function matchMediaServerCollectionMembers(source: Awaited<ReturnType<typeof readMediaServerCollectionSource>>, catalog: NativeCollectionItem[]) {
  const reasons = new Set(source.reasonCodes), items: { identityId: string; title: string; tmdbId: string; remoteItemId: string }[] = [];
  if (catalog.length > 5000 || new Set(catalog.map(item => item.id)).size !== catalog.length) reasons.add("native-catalog-unavailable");
  for (const member of source.items) {
    const matches = catalog.filter(item => item.tmdbId === member.tmdbId);
    if (matches.length !== 1) { reasons.add(matches.length ? "native-member-ambiguous" : "native-member-missing"); continue; }
    items.push({ ...member, remoteItemId: matches[0]!.id });
  }
  if (new Set(items.map(item => item.remoteItemId)).size !== items.length) reasons.add("native-member-ambiguous");
  return { items, reasonCodes: [...reasons].sort(), bindingRevision: mediaCollectionDigest(items.map(({ identityId, tmdbId, remoteItemId }) => ({ identityId, tmdbId, remoteItemId }))) };
}

/** Keep an owned collection nonempty and at most100 items even during a disjoint replacement. */
export function planMediaServerCollectionMembership(kind: "plex" | "jellyfin", before: readonly string[], desired: readonly string[]) {
  if (!before.length || !desired.length || before.length > 100 || desired.length > 100 ||
      new Set(before).size !== before.length || new Set(desired).size !== desired.length) throw new Error("Collection membership requires a complete nonempty bounded selection");
  const current = new Set(before), wanted = new Set(desired), steps: { action: "add" | "remove"; itemIds: string[] }[] = [];
  const remove = (ids: string[]) => {
    for (let offset = 0; offset < ids.length; offset += kind === "plex" ? 1 : 100) {
      const chunk = ids.slice(offset, offset + (kind === "plex" ? 1 : 100));
      if (current.size - chunk.length < 1) throw new Error("Collection update cannot empty the current native collection");
      steps.push({ action: "remove", itemIds: chunk }); chunk.forEach(id => current.delete(id));
    }
  };
  const extras = before.filter(id => !wanted.has(id));
  remove(extras.slice(0, Math.min(extras.length, before.length - 1)));
  let missing = desired.filter(id => !current.has(id));
  const initial = missing.slice(0, 100 - current.size);
  if (initial.length) { steps.push({ action: "add", itemIds: initial }); initial.forEach(id => current.add(id)); }
  remove([...current].filter(id => !wanted.has(id)));
  missing = desired.filter(id => !current.has(id));
  if (missing.length) steps.push({ action: "add", itemIds: missing });
  return steps;
}
