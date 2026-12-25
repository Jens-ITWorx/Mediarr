import { createHash } from "node:crypto";
import { parse as parseYaml } from "yaml";
import type { Db, IndexerDefinitionsTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { validateDefinition, type IndexerDefinition } from "./schema.js";

/** Bounded read-only provenance proof for consumers that already read a size-limited row. */
export function parseStoredIndexerDefinition(yamlText:string,expectedSha:string):IndexerDefinition|null{
  if(Buffer.byteLength(yamlText,"utf8")>512*1024||!/^[a-f0-9]{64}$/.test(expectedSha)||createHash("sha256").update(yamlText).digest("hex")!==expectedSha)return null;
  try{return validateDefinition(parseYaml(yamlText,{maxAliasCount:20})).definition;}catch{return null;}
}

/**
 * Definition import store with mandatory provenance (ADR 0002): every imported definition
 * records its source URL (null = locally authored), SHA-256 and import time. Invalid
 * definitions are stored WITH their validation errors so the user sees exactly why an import
 * cannot be used, but they can never be instantiated.
 */
export class DefinitionStore {
  constructor(private readonly db: Db) {}

  async import(yamlText: string, sourceUrl: string | null): Promise<IndexerDefinitionsTable> {
    let parsed: unknown = null;
    let validation: ReturnType<typeof validateDefinition>;
    try {
      parsed = parseYaml(yamlText);
      validation = validateDefinition(parsed);
    } catch (err) {
      validation = {
        valid: false,
        errors: [`YAML parse error: ${(err as Error).message}`],
        unsupported: [],
        status: "invalid",
        definition: null,
      };
    }

    // a well-formed definition that uses an unsupported feature keeps its own id and name, so the
    // operator recognises it and a later re-import (or a runtime that gained the feature) updates it
    const declared =
      validation.status === "unsupported" ? (parsed as { id?: unknown; name?: unknown } | null) : null;
    const id =
      validation.definition?.id ??
      (typeof declared?.id === "string" ? declared.id : null) ??
      `invalid-${createHash("sha256").update(yamlText).digest("hex").slice(0, 8)}`;
    const name =
      validation.definition?.name ?? (typeof declared?.name === "string" ? declared.name : null) ?? id;
    const row: IndexerDefinitionsTable = {
      id,
      name,
      yaml: yamlText,
      source_url: sourceUrl,
      sha256: createHash("sha256").update(yamlText).digest("hex"),
      imported_at: nowIso(),
      schema_valid: validation.valid ? 1 : 0,
      validation_errors: validation.valid ? null : JSON.stringify(validation.errors),
    };

    const existing = await this.db
      .selectFrom("indexer_definitions")
      .select(["id", "sha256"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (existing) {
      if (existing.sha256 === row.sha256) {
        // unchanged re-import: only refresh the verdict when the runtime's support has changed
        await this.db
          .updateTable("indexer_definitions")
          .set({ schema_valid: row.schema_valid, validation_errors: row.validation_errors })
          .where("id", "=", id)
          .execute();
        return row;
      }
      await this.db
        .updateTable("indexer_definitions")
        .set({ ...row })
        .where("id", "=", id)
        .execute();
    } else {
      await this.db.insertInto("indexer_definitions").values(row).execute();
    }
    return row;
  }

  async get(id: string): Promise<{ row: IndexerDefinitionsTable; definition: IndexerDefinition } | null> {
    const row = await this.db
      .selectFrom("indexer_definitions")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) return null;
    // validated against the current runtime, so an import stored before a feature was supported
    // becomes usable and a stored verdict can never let an unsupported definition run
    // stored-valid YAML that no longer parses throws, so callers report corrupt data instead of
    // "missing"; a row stored as invalid that does not parse simply stays unusable
    let parsed: unknown;
    try {
      parsed = parseYaml(row.yaml);
    } catch (error) {
      if (row.schema_valid === 1) throw error;
      return null;
    }
    const validation = validateDefinition(parsed);
    if (!validation.definition) return null;
    return { row, definition: validation.definition };
  }

  /** The stored row whatever its validity (compatibility reports, "test this definition"). */
  async row(id: string): Promise<IndexerDefinitionsTable | null> {
    return (
      (await this.db.selectFrom("indexer_definitions").selectAll().where("id", "=", id).executeTakeFirst()) ?? null
    );
  }

  async list(): Promise<IndexerDefinitionsTable[]> {
    return this.db.selectFrom("indexer_definitions").selectAll().orderBy("name").execute();
  }

  async remove(id: string): Promise<void> {
    await this.db.deleteFrom("indexer_definitions").where("id", "=", id).execute();
  }
}
