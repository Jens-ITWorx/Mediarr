import { isPostgresDb, sql, type Db } from "@mediarr/database";

type CanonicalOwner = { kind: "author" | "work"; identityId: string };

/** Call under the canonical parent's existing lock; do not lock children or acquire ISBN here. */
export async function hasPendingBookImport(db: Db, owner: CanonicalOwner): Promise<boolean> {
  const column = owner.kind === "author" ? "work.author_identity_id" : "work.identity_id";
  const book = await db
    .selectFrom("book_import_fulfillments as intent")
    .innerJoin("book_editions as edition", "edition.id", "intent.edition_id")
    .innerJoin("works as work", "work.identity_id", "edition.work_identity_id")
    .select(sql<number>`1`.as("present"))
    .where(column, "=", owner.identityId)
    .where("intent.status", "=", "pending")
    .limit(1)
    .executeTakeFirst();
  if (book) return true;
  return hasPendingAudiobookImport(db, owner);
}

/** Audiobook bindings include the complete Author row, including its sort name. */
export async function hasPendingAudiobookImport(db: Db, owner: CanonicalOwner): Promise<boolean> {
  const column = owner.kind === "author" ? "work.author_identity_id" : "work.identity_id";
  const audio = await db
    .selectFrom("audiobook_import_fulfillments as intent")
    .innerJoin("audiobook_editions as edition", "edition.identity_id", "intent.edition_identity_id")
    .innerJoin("works as work", "work.identity_id", "edition.work_identity_id")
    .select(sql<number>`1`.as("present"))
    .where(column, "=", owner.identityId)
    .where("intent.status", "=", "pending")
    .limit(1)
    .executeTakeFirst();
  return !!audio;
}

/** Readiness only, under the changed parent's lock. Never upgrades or verifies a retained receipt. */
export async function hasLegacyPendingAudiobookImport(
  db: Db,
  owner: { kind: "author" | "work" | "edition"; identityId: string }
): Promise<boolean> {
  const column =
    owner.kind === "edition"
      ? "edition.identity_id"
      : owner.kind === "author"
        ? "work.author_identity_id"
        : "work.identity_id";
  let cursor: string | undefined;
  for (let count = 0; count <= 32; count++) {
    const bounded = (field: "intent.plan_id" | "intent.payload", bytes: number) =>
      sql<string | null>`case when ${
        isPostgresDb(db)
          ? sql`octet_length(${sql.ref(field)})`
          : sql`length(cast(${sql.ref(field)} as blob))`
      } <= ${bytes} then ${sql.ref(field)} else null end`;
    let query = db
      .selectFrom("audiobook_import_fulfillments as intent")
      .innerJoin(
        "audiobook_editions as edition",
        "edition.identity_id",
        "intent.edition_identity_id"
      )
      .innerJoin("works as work", "work.identity_id", "edition.work_identity_id")
      .select([
        bounded("intent.plan_id", 256).as("id"),
        bounded("intent.payload", 262144).as("payload"),
      ])
      .where(column, "=", owner.identityId)
      .where("intent.status", "=", "pending")
      .orderBy("intent.plan_id")
      .limit(1);
    if (cursor !== undefined) query = query.where("intent.plan_id", ">", cursor);
    const row = await query.executeTakeFirst();
    if (!row) return false;
    if (count === 32 || !row.id || !row.payload) return true;
    try {
      const payload: unknown = JSON.parse(row.payload);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return true;
      const value = payload as Record<string, unknown>;
      if (
        value.version !== 1 ||
        value.bindingVersion !== 2 ||
        typeof value.binding !== "string" ||
        !value.binding.trim() ||
        !Array.isArray(value.parts) ||
        !value.parts.length ||
        !Array.isArray(value.targets) ||
        !value.targets.length
      )
        return true;
      if (Object.hasOwn(value, "purpose")) {
        const generation = value.generation;
        if (
          value.purpose !== "generated-m4b" ||
          !generation ||
          typeof generation !== "object" ||
          Array.isArray(generation)
        )
          return true;
        const g = generation as Record<string, unknown>;
        if (
          value.parts.length !== 1 ||
          value.targets.length !== 1 ||
          value.kind !== "single-file" ||
          typeof g.authorityRevision !== "string" ||
          !/^[a-f0-9]{64}$/.test(g.authorityRevision) ||
          typeof g.sourceRepresentationId !== "string" ||
          !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
            g.sourceRepresentationId
          ) ||
          !["retain", "recycle"].includes(g.sourcePolicy as string) ||
          !Array.isArray(g.sources) ||
          !g.sources.length ||
          g.sources.length > 4096
        )
          return true;
      } else if (Object.hasOwn(value, "generation")) return true;
    } catch {
      return true;
    }
    cursor = row.id;
  }
  return true;
}
