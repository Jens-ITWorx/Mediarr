import type { Dirent } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { Db } from "@mediarr/database";
import { containPath, type RegisteredRoot } from "./roots.js";

/**
 * Unpack reconciliation for the Workbench (M30 × W1.5).
 *
 * When automatic import stops at UNPACK_RECONCILIATION_REQUIRED / UNSAFE_ARCHIVE, the operator needs
 * the full truth: the original payload, the unpack operation, what the archive DECLARED, what was
 * ACTUALLY produced, and why the engine stopped. Crucially, output the safety layer never declared is
 * surfaced as UNDECLARED and can never be approved in bulk — there is deliberately no "trust the
 * extractor" action. Safety classification stays authoritative; the operator may only choose among
 * outputs the guard already accepted, or reject the operation.
 */

export type ReconciliationOutputState =
  "declared-present" | "declared-missing" | "undeclared" | "filtered";

export interface ReconciliationOutput {
  path: string;
  relativePath: string;
  sizeBytes: number | null;
  state: ReconciliationOutputState;
  /** an undeclared output is never selectable for import */
  selectable: boolean;
  note: string | null;
}

export interface UnpackReconciliation {
  operationId: string;
  grabId: string;
  status: string;
  /** the original archive/download — always preserved, never mutated */
  sourcePath: string;
  stagingPath: string | null;
  archiveCount: number;
  declaredEntryCount: number;
  extractedBytes: number;
  error: string | null;
  /** why automatic import stopped, in operator language */
  stoppedBecause: string;
  safetyClassification: "SAFE" | "UNSAFE_ARCHIVE" | "ENVIRONMENT" | "UNKNOWN";
  declaredEntries: { path: string; sizeBytes: number | null }[];
  outputs: ReconciliationOutput[];
  createdAt: string;
  updatedAt: string;
}

interface ManifestShape {
  entries?: { path?: string; sizeBytes?: number }[];
}

/** Split the engine's failure reason into a classification the UI can act on. */
export function classifyUnpackFailure(
  status: string,
  error: string | null
): { classification: UnpackReconciliation["safetyClassification"]; stoppedBecause: string } {
  const text = (error ?? "").toUpperCase();
  if (
    /UNSAFE_ARCHIVE|UNSUPPORTED_ARCHIVE|ARCHIVE_BUDGET_EXCEEDED|OUTPUT_VERIFICATION_FAILED/.test(
      text
    )
  ) {
    return {
      classification: "UNSAFE_ARCHIVE",
      stoppedBecause:
        "The archive failed the unpack safety gate. The exact release was rejected and the original payload was preserved as evidence.",
    };
  }
  if (/EXTRACTOR_UNAVAILABLE|INSUFFICIENT_STAGING_SPACE|EXTRACTION_FAILED/.test(text)) {
    return {
      classification: "ENVIRONMENT",
      stoppedBecause:
        "The archive could not be prepared for import because of the environment (missing extractor, space, or a failed extraction). The original payload was preserved.",
    };
  }
  if (status === "staged" || status === "imported") {
    return {
      classification: "SAFE",
      stoppedBecause: "Extraction completed within the safety budget.",
    };
  }
  return {
    classification: "UNKNOWN",
    stoppedBecause: error ?? "Automatic import stopped and the operation was retained for review.",
  };
}

export class UnpackReconciliationService {
  constructor(
    private readonly db: Db,
    private readonly roots: RegisteredRoot[]
  ) {}

  /** Operations awaiting operator reconciliation. */
  async list(limit = 100): Promise<UnpackReconciliation[]> {
    const rows = await this.db
      .selectFrom("unpack_operations")
      .selectAll()
      .where("status", "in", ["failed", "needs_review"])
      .orderBy("updated_at", "desc")
      .limit(limit)
      .execute();
    const out: UnpackReconciliation[] = [];
    for (const row of rows) out.push(await this.#hydrate(row));
    return out;
  }

  async byGrab(grabId: string): Promise<UnpackReconciliation | null> {
    const row = await this.db
      .selectFrom("unpack_operations")
      .selectAll()
      .where("grab_id", "=", grabId)
      .executeTakeFirst();
    return row ? this.#hydrate(row) : null;
  }

  async byId(operationId: string): Promise<UnpackReconciliation | null> {
    const row = await this.db
      .selectFrom("unpack_operations")
      .selectAll()
      .where("id", "=", operationId)
      .executeTakeFirst();
    return row ? this.#hydrate(row) : null;
  }

  /**
   * Reject the operation: the operator declines the extracted output entirely. This records the
   * decision; it deliberately performs no filesystem mutation here — cleanup runs through the
   * journaled path that owns the staging directory.
   */
  async reject(operationId: string, reason: string): Promise<void> {
    await this.db
      .updateTable("unpack_operations")
      .set({
        status: "failed",
        error: `rejected by operator: ${reason}`,
        updated_at: new Date().toISOString(),
      })
      .where("id", "=", operationId)
      .execute();
  }

  async #hydrate(row: {
    id: string;
    grab_id: string;
    status: string;
    source_path: string;
    staging_path: string | null;
    archive_count: number;
    entry_count: number;
    extracted_bytes: number;
    manifest: string | null;
    error: string | null;
    created_at: string;
    updated_at: string;
  }): Promise<UnpackReconciliation> {
    const manifest: ManifestShape = row.manifest
      ? ((): ManifestShape => {
          try {
            return JSON.parse(row.manifest) as ManifestShape;
          } catch {
            return {};
          }
        })()
      : {};
    const declaredEntries = (manifest.entries ?? []).map((e) => ({
      path: String(e.path ?? ""),
      sizeBytes: typeof e.sizeBytes === "number" ? e.sizeBytes : null,
    }));
    const { classification, stoppedBecause } = classifyUnpackFailure(row.status, row.error);

    const outputs = row.staging_path ? await this.#outputs(row.staging_path, declaredEntries) : [];

    return {
      operationId: row.id,
      grabId: row.grab_id,
      status: row.status,
      sourcePath: row.source_path,
      stagingPath: row.staging_path,
      archiveCount: Number(row.archive_count),
      declaredEntryCount: Number(row.entry_count),
      extractedBytes: Number(row.extracted_bytes),
      error: row.error,
      stoppedBecause,
      safetyClassification: classification,
      declaredEntries,
      outputs,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * Compare the archive's DECLARED entries against what is actually on disk. Anything present but not
   * declared is UNDECLARED and non-selectable: the safety layer never accounted for it, so this
   * reconciliation flow cannot approve it. A separate privileged manual-import plan for an otherwise
   * valid file in a registered root remains a distinct operation with its own evidence and fences.
   */
  async #outputs(
    stagingPath: string,
    declared: { path: string; sizeBytes: number | null }[]
  ): Promise<ReconciliationOutput[]> {
    // The staging path must itself be inside a registered root before we enumerate it.
    let stagingReal: string;
    try {
      stagingReal = (await containPath(stagingPath, this.roots)).realPath;
    } catch {
      return [];
    }

    const declaredSet = new Set(declared.map((d) => normalize(d.path)));
    const seen = new Set<string>();
    const outputs: ReconciliationOutput[] = [];

    const stack: string[] = [stagingReal];
    let visited = 0;
    while (stack.length > 0 && visited < 5000) {
      const dir = stack.pop()!;
      let entries: Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        visited++;
        const full = path.join(dir, entry.name);
        const rel = normalize(path.relative(stagingReal, full));
        if (entry.isSymbolicLink()) {
          outputs.push({
            path: full,
            relativePath: rel,
            sizeBytes: null,
            state: "undeclared",
            selectable: false,
            note: "a link in extractor output is never followed or imported",
          });
          continue;
        }
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!entry.isFile()) continue;
        let size: number | null = null;
        try {
          size = (await fsp.stat(full)).size;
        } catch {
          size = null;
        }
        const isDeclared = declaredSet.has(rel);
        seen.add(rel);
        outputs.push({
          path: full,
          relativePath: rel,
          sizeBytes: size,
          state: isDeclared ? "declared-present" : "undeclared",
          selectable: isDeclared,
          note: isDeclared
            ? null
            : "UNDECLARED — the archive never declared this file, so the safety plan never accounted for it. It cannot be approved for import.",
        });
      }
    }

    for (const d of declared) {
      const rel = normalize(d.path);
      if (!seen.has(rel)) {
        outputs.push({
          path: path.join(stagingReal, rel),
          relativePath: rel,
          sizeBytes: d.sizeBytes,
          state: "declared-missing",
          selectable: false,
          note: "declared by the archive but not produced — extraction stopped or the entry was rejected",
        });
      }
    }

    outputs.sort((a, b) => (a.relativePath < b.relativePath ? -1 : 1));
    return outputs;
  }
}

function normalize(p: string): string {
  return p.split(path.sep).join("/").replace(/^\.\//, "").replace(/^\/+/, "");
}
