import { randomUUID } from "node:crypto";
import type { Db, IdentityKind, ExternalAliasesTable, TitleAliasesTable, IdentityConflictsTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";

/**
 * Numbers that point at something a title belongs to: a film's TMDB collection, a comic issue's
 * ComicVine volume. Only that thing itself owns the number, so everything else may share it.
 * `null` means no Mediarr identity owns it.
 */
const REFERENCE_OWNERS: Readonly<Record<string, IdentityKind | null>> = {
  "tmdb:collection": "collection",
  "comicvine:comic": "comic-series",
  "comicvine:comicvine-publisher": null,
  "musicbrainz:musicbrainz-artist": null,
};

/**
 * Identity graph repository. The invariant everything else depends on: a Mediarr identity id,
 * once created, never changes. Provider IDs are aliases — they can be added, re-pointed
 * (provider changed its ID) or conflict, and none of that touches the primary identity.
 */
export class IdentityRepository {
  constructor(private readonly db: Db) {}

  async create(kind: IdentityKind): Promise<string> {
    const id = randomUUID();
    const now = nowIso();
    await this.db
      .insertInto("media_identities")
      .values({ id, kind, created_at: now, updated_at: now })
      .execute();
    return id;
  }

  /**
   * Attaches or updates a provider alias. One (identity, provider, namespace) row exists at most
   * — a provider changing its ID for the same entity is an update, preserving identity stability.
   * If the same (provider, namespace, value) already points at a DIFFERENT identity, the alias is
   * still written for this identity and an IdentityConflict is recorded — never a silent merge.
   * A shared reference (two films in one collection) is no conflict: see REFERENCE_OWNERS.
   * Returns the id of the open conflict when one was detected.
   */
  async setExternalAlias(
    identityId: string,
    alias: { provider: string; namespace: string; value: string; confidence?: number }
  ): Promise<{ conflictId: string | null }> {
    const now = nowIso();
    const confidence = alias.confidence ?? 1;

    const ownerKind = REFERENCE_OWNERS[`${alias.provider}:${alias.namespace}`];
    const holders = await this.db
      .selectFrom("external_aliases")
      .innerJoin("media_identities", "media_identities.id", "external_aliases.identity_id")
      .select(["identity_id", "media_identities.kind as kind"])
      .where("provider", "=", alias.provider)
      .where("namespace", "=", alias.namespace)
      .where("value", "=", alias.value)
      .where("identity_id", "!=", identityId)
      .execute();

    const existing = await this.db
      .selectFrom("external_aliases")
      .select(["id"])
      .where("identity_id", "=", identityId)
      .where("provider", "=", alias.provider)
      .where("namespace", "=", alias.namespace)
      .executeTakeFirst();

    if (existing) {
      await this.db
        .updateTable("external_aliases")
        .set({ value: alias.value, confidence, verified_at: now })
        .where("id", "=", existing.id)
        .execute();
    } else {
      await this.db
        .insertInto("external_aliases")
        .values({
          id: randomUUID(),
          identity_id: identityId,
          provider: alias.provider,
          namespace: alias.namespace,
          value: alias.value,
          confidence,
          verified_at: now,
          created_at: now,
        })
        .execute();
    }

    let conflictId: string | null = null;
    let other = holders[0];
    if (other && ownerKind !== undefined) {
      const self = await this.db
        .selectFrom("media_identities")
        .select("kind")
        .where("id", "=", identityId)
        .executeTakeFirst();
      other =
        self?.kind === ownerKind ? holders.find((holder) => holder.kind === ownerKind) : undefined;
    }
    if (other) {
      const open = await this.db
        .selectFrom("identity_conflicts")
        .select(["id"])
        .where("provider", "=", alias.provider)
        .where("namespace", "=", alias.namespace)
        .where("value", "=", alias.value)
        .where("status", "=", "open")
        .executeTakeFirst();
      if (open) {
        conflictId = open.id;
      } else {
        conflictId = randomUUID();
        await this.db
          .insertInto("identity_conflicts")
          .values({
            id: conflictId,
            provider: alias.provider,
            namespace: alias.namespace,
            value: alias.value,
            identity_a: other.identity_id,
            identity_b: identityId,
            status: "open",
            resolution: null,
            detected_at: now,
            resolved_at: null,
          })
          .execute();
      }
    }
    return { conflictId };
  }

  async findByExternalAlias(
    provider: string,
    namespace: string,
    value: string
  ): Promise<string[]> {
    const rows = await this.db
      .selectFrom("external_aliases")
      .select(["identity_id"])
      .where("provider", "=", provider)
      .where("namespace", "=", namespace)
      .where("value", "=", value)
      .execute();
    return rows.map((r) => r.identity_id);
  }

  async listAliases(identityId: string): Promise<ExternalAliasesTable[]> {
    return this.db
      .selectFrom("external_aliases")
      .selectAll()
      .where("identity_id", "=", identityId)
      .execute();
  }

  async addTitleAlias(
    identityId: string,
    title: string,
    options: Partial<Pick<TitleAliasesTable, "language" | "region" | "type">> = {}
  ): Promise<void> {
    await this.db
      .insertInto("title_aliases")
      .values({
        id: randomUUID(),
        identity_id: identityId,
        title,
        language: options.language ?? null,
        region: options.region ?? null,
        type: options.type ?? "aka",
        created_at: nowIso(),
      })
      .execute();
  }

  async listTitleAliases(identityId: string): Promise<TitleAliasesTable[]> {
    return this.db
      .selectFrom("title_aliases")
      .selectAll()
      .where("identity_id", "=", identityId)
      .execute();
  }

  async listOpenConflicts(): Promise<IdentityConflictsTable[]> {
    return this.db
      .selectFrom("identity_conflicts")
      .selectAll()
      .where("status", "=", "open")
      .execute();
  }

  /**
   * Closes conflicts that earlier versions recorded for a shared reference. Aliases and titles stay
   * as they are; a conflict between two real owners stays open. Safe to repeat.
   */
  async closeReferenceConflicts(): Promise<number> {
    let closed = 0;
    for (const [key, ownerKind] of Object.entries(REFERENCE_OWNERS)) {
      const [provider, namespace] = key.split(":") as [string, string];
      const rows = await this.db
        .selectFrom("identity_conflicts as c")
        .innerJoin("media_identities as a", "a.id", "c.identity_a")
        .innerJoin("media_identities as b", "b.id", "c.identity_b")
        .select(["c.id", "a.kind as kindA", "b.kind as kindB"])
        .where("c.status", "=", "open")
        .where("c.provider", "=", provider)
        .where("c.namespace", "=", namespace)
        .execute();
      for (const row of rows) {
        if (row.kindA === ownerKind && row.kindB === ownerKind) continue;
        await this.resolveConflict(row.id, "shared-reference: not the same title");
        closed++;
      }
    }
    return closed;
  }

  async resolveConflict(conflictId: string, resolution: string): Promise<void> {
    await this.db
      .updateTable("identity_conflicts")
      .set({ status: "resolved", resolution, resolved_at: nowIso() })
      .where("id", "=", conflictId)
      .execute();
  }
}
