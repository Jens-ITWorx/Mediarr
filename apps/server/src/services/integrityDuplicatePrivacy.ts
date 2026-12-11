import path from "node:path";
import { sql, type Db } from "@mediarr/database";
import { registerPrivacyCorrelation } from "@mediarr/jobs";
import { isWithin, type RegisteredRoot } from "@mediarr/workbench";
import { adultEvidenceIds, mentionsAdult, mentionsAdultText } from "./adultScope.js";

/** Apply before SQL limits/counts so unassociated private-root assets do not affect public bounds. */
export function privateDuplicateRootPath(
  column: "asset.path" | "file_assets.path",
  roots: readonly RegisteredRoot[]
) {
  const predicates = roots
    .filter((root) => root.domain === "adult")
    .map((root) => {
      let prefix = path.resolve(root.path).replace(/\\/g, "/").replace(/\/$/, "");
      if (process.platform === "win32") prefix = prefix.toLowerCase();
      prefix += "/";
      const normalized = sql<string>`replace(${sql.ref(column)}, ${"\\"}, ${"/"})`;
      const expression =
        process.platform === "win32" ? sql<string>`lower(${normalized})` : normalized;
      return sql<boolean>`substr(${expression}, 1, length(${prefix})) = ${prefix}`;
    });
  return predicates.length
    ? sql<boolean>`(${sql.join(predicates, sql` or `)})`
    : sql<boolean>`false`;
}

/** Current associations plus permanent intent/correlation provenance. No inferred title/reason marker. */
export async function privateDuplicateEvidence(
  db: Db,
  roots: readonly RegisteredRoot[],
  value: unknown
): Promise<boolean> {
  if (mentionsAdult(value, await adultEvidenceIds(db))) return true;
  const privateRoots = roots.filter((root) => root.domain === "adult");
  if (privateRoots.some((root) => mentionsAdultText(value, root.path))) return true;
  const ids = new Set<string>(),
    assetIds = new Set<string>();
  let budget = 50_000;
  const walk = (item: unknown, depth: number, key: string | null): void => {
    if (--budget < 0 || depth > 16) {
      budget = -1;
      return;
    }
    if (typeof item === "string") {
      if (key === "correlationId" || key === "correlation_id") {
        if (item.length > 8192) {
          budget = -1;
          return;
        }
        if (item.length > 0) ids.add(item);
      }
      if (/^[a-f0-9-]{36}$/i.test(item)) {
        ids.add(item);
        assetIds.add(item);
      } else if ((key === "id" || key === "candidateId") && /^[a-f0-9]{64}$/.test(item))
        ids.add(item);
      else if (
        item.startsWith("integrity-duplicate-remediation:") ||
        item.startsWith("integrity-generic-duplicate-remediation:")
      ) {
        ids.add(item);
        for (const part of item.split(":"))
          if (/^[a-f0-9-]{36}$/i.test(part) || /^[a-f0-9]{64}$/.test(part)) ids.add(part);
      }
    } else if (Array.isArray(item)) item.forEach((child) => walk(child, depth + 1, key));
    else if (item && typeof item === "object")
      Object.entries(item).forEach(([childKey, child]) => walk(child, depth + 1, childKey));
  };
  walk(value, 0, null);
  if (budget < 0 || ids.size > 8192) return true;
  const allIds = [...ids];
  for (let offset = 0; offset < allIds.length; offset += 500) {
    const marker = await db
      .selectFrom("privacy_correlations")
      .select("correlation_id")
      .where("scope", "=", "adult")
      .where("correlation_id", "in", allIds.slice(offset, offset + 500))
      .executeTakeFirst();
    if (marker) return true;
  }
  if (privateRoots.length) {
    const assets = [...assetIds];
    for (let offset = 0; offset < assets.length; offset += 500) {
      const files = await db
        .selectFrom("file_assets")
        .select("path")
        .where("id", "in", assets.slice(offset, offset + 500))
        .execute();
      if (
        files.some((file) =>
          privateRoots.some((root) => isWithin(path.resolve(root.path), path.resolve(file.path)))
        )
      )
        return true;
    }
  }
  return false;
}

/** Call inside the owning journal/audit transaction, before any media effect. */
export async function recordDuplicatePrivacy(
  db: Db,
  roots: readonly RegisteredRoot[],
  input: { id: string; correlationId: string; plan: unknown }
): Promise<void> {
  const record = async (exec: Db) => {
    if (!(await privateDuplicateEvidence(exec, roots, input))) return;
    await registerPrivacyCorrelation(exec, input.id, "adult");
    await registerPrivacyCorrelation(exec, input.correlationId, "adult");
    const [prefix, candidate] = input.correlationId.split(":");
    if (
      prefix === "integrity-generic-duplicate-remediation" &&
      candidate &&
      /^[a-f0-9]{64}$/.test(candidate)
    )
      await registerPrivacyCorrelation(exec, candidate, "adult");
  };
  if (db.isTransaction) await record(db);
  else await db.transaction().execute(record);
}
