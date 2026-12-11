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
    let parsed: unknown;
    let validation: ReturnType<typeof validateDefinition>;
    try {
      parsed = parseYaml(yamlText);
      validation = validateDefinition(parsed);
    } catch (err) {
      validation = { valid: false, errors: [`YAML parse error: ${(err as Error).message}`], definition: null };
    }

    const id =
      validation.definition?.id ??
      `invalid-${createHash("sha256").update(yamlText).digest("hex").slice(0, 8)}`;
    const row: IndexerDefinitionsTable = {
      id,
      name: validation.definition?.name ?? id,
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
      if (existing.sha256 === row.sha256) return row; // unchanged re-import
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
    if (!row || row.schema_valid !== 1) return null;
    const validation = validateDefinition(parseYaml(row.yaml));
    if (!validation.definition) return null;
    return { row, definition: validation.definition };
  }

  async list(): Promise<IndexerDefinitionsTable[]> {
    return this.db.selectFrom("indexer_definitions").selectAll().orderBy("name").execute();
  }

  async remove(id: string): Promise<void> {
    await this.db.deleteFrom("indexer_definitions").where("id", "=", id).execute();
  }
}
