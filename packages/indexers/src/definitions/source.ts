import type { HttpRequester } from "@mediarr/networking";
import { parse as parseYaml } from "yaml";
import type { DefinitionStore } from "./store.js";

/**
 * IndexerDefinitionSource (master TODO 202/177). Per ADR 0002 Mediarr bundles no definitions: a
 * source is a location the operator chose. A remote source is either one YAML definition or a JSON
 * index — an array of definition URLs (relative URLs resolve against the index). Every fetched
 * definition is imported through the DefinitionStore, so provenance (source URL, SHA-256, time)
 * and schema validation stay mandatory and an unchanged definition is never rewritten.
 */
export interface FetchedDefinition {
  yaml: string;
  sourceUrl: string;
}

export interface IndexerDefinitionSource {
  key: string;
  fetch(): Promise<{ definitions: FetchedDefinition[]; failed: { url: string; error: string }[] }>;
}

const MAX_DEFINITION_BYTES = 512 * 1024;
const MAX_INDEX_ENTRIES = 200;

export class RemoteDefinitionSource implements IndexerDefinitionSource {
  readonly key: string;
  constructor(
    private readonly http: HttpRequester,
    private readonly url: string
  ) {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("definition source must be an http(s) URL");
    }
    this.key = `remote:${parsed.href}`;
  }

  async #get(url: string): Promise<string> {
    const res = await this.http.request(url, {
      method: "GET",
      headers: { accept: "application/yaml, application/json, text/plain;q=0.8" },
      timeoutMs: 20_000,
      maxResponseBytes: MAX_DEFINITION_BYTES,
    });
    if (res.statusCode !== 200) throw new Error(`HTTP ${res.statusCode}`);
    return res.text();
  }

  async fetch() {
    const failed: { url: string; error: string }[] = [];
    const body = await this.#get(this.url);
    let index: unknown = null;
    if (/^\s*\[/.test(body)) {
      try {
        index = JSON.parse(body);
      } catch {
        index = null;
      }
    }
    if (!Array.isArray(index))
      return { definitions: [{ yaml: body, sourceUrl: this.url }], failed };
    const definitions: FetchedDefinition[] = [];
    for (const entry of index.slice(0, MAX_INDEX_ENTRIES)) {
      if (typeof entry !== "string") continue;
      let target: string;
      try {
        target = new URL(entry, this.url).href;
      } catch {
        failed.push({ url: String(entry).slice(0, 200), error: "invalid URL" });
        continue;
      }
      // an index may only point at its own origin: it cannot steer requests at other hosts (LAN)
      if (new URL(target).origin !== new URL(this.url).origin) {
        failed.push({ url: target.slice(0, 200), error: "outside the index's origin" });
        continue;
      }
      try {
        definitions.push({ yaml: await this.#get(target), sourceUrl: target });
      } catch (error) {
        failed.push({ url: target, error: error instanceof Error ? error.message : String(error) });
      }
    }
    if (index.length > MAX_INDEX_ENTRIES) {
      failed.push({ url: this.url, error: `index truncated to ${MAX_INDEX_ENTRIES} entries` });
    }
    return { definitions, failed };
  }
}

function declaredId(yamlText: string): string | null {
  try {
    const parsed = parseYaml(yamlText) as { id?: unknown } | null;
    return typeof parsed?.id === "string" ? parsed.id : null;
  } catch {
    return null;
  }
}

export interface DefinitionSyncReport {
  created: string[];
  updated: string[];
  unchanged: string[];
  invalid: { id: string; errors: string[] }[];
  failed: { url: string; error: string }[];
}

/** Fetch every source and import what it returns; one failing source never stops the others. */
export async function syncDefinitionSources(
  store: DefinitionStore,
  sources: readonly IndexerDefinitionSource[]
): Promise<DefinitionSyncReport> {
  const report: DefinitionSyncReport = {
    created: [],
    updated: [],
    unchanged: [],
    invalid: [],
    failed: [],
  };
  const before = new Map((await store.list()).map((row) => [row.id, row.sha256]));
  const origins = new Map((await store.list()).map((row) => [row.id, row.source_url]));
  for (const source of sources) {
    let fetched: Awaited<ReturnType<IndexerDefinitionSource["fetch"]>>;
    try {
      fetched = await source.fetch();
    } catch (error) {
      report.failed.push({
        url: source.key.replace(/^remote:/, ""),
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    report.failed.push(...fetched.failed);
    for (const definition of fetched.definitions) {
      // a definition imported from one source is never silently replaced by another source
      const id = declaredId(definition.yaml);
      const recorded = id ? origins.get(id) : undefined;
      if (id && recorded !== undefined && recorded !== definition.sourceUrl) {
        report.failed.push({
          url: definition.sourceUrl,
          error: `definition "${id}" was imported from ${recorded ?? "a local file"}; remove it first to replace it`,
        });
        continue;
      }
      const row = await store.import(definition.yaml, definition.sourceUrl);
      origins.set(row.id, definition.sourceUrl);
      if (row.schema_valid !== 1) {
        report.invalid.push({
          id: row.id,
          errors: row.validation_errors ? (JSON.parse(row.validation_errors) as string[]) : [],
        });
      }
      const previous = before.get(row.id);
      if (previous === undefined) report.created.push(row.id);
      else if (previous === row.sha256) report.unchanged.push(row.id);
      else report.updated.push(row.id);
      before.set(row.id, row.sha256);
    }
  }
  return report;
}
