import { createHash } from "node:crypto";
import { validateReleaseRestrictionSpec } from "@mediarr/release-engine";
type ReleaseRestrictionSpec = ReturnType<typeof validateReleaseRestrictionSpec>;
import type { SourceInfo } from "./types.js";

export interface ArrRestrictionPayload {
  spec: ReleaseRestrictionSpec;
  sourceId: string;
}
function terms(value: unknown): { type: "phrase"; value: string }[] {
  // Arr's legacy string DTO splits commas with TrimEntries/RemoveEmptyEntries;
  // array DTOs preserve each literal term, including meaningful edge whitespace.
  const list =
    typeof value === "string"
      ? value
          .split(",")
          .map((v) => v.trim())
          .filter(Boolean)
      : value === null
        ? []
        : value;
  if (!Array.isArray(list) || list.length > 32)
    throw new Error("unsupported or oversized term list");
  return list.map((value) => {
    if (typeof value !== "string" || !value || value !== value.trim() || value.length > 200)
      throw new Error("literal terms exceed native bounds or contain meaningful edge whitespace");
    // .NET slash-delimited regex/flags are not certified equivalent to RE2. Do not
    // weaken either an OR Require group or a Reject group by dropping one term.
    if (value.includes("/"))
      throw new Error(
        "donor regex or slash syntax requires explicit native review; no .NET-to-RE2 parity is claimed"
      );
    return { type: "phrase" as const, value };
  });
}
/** Lidarr release profiles filter music releases with the same substring semantics. */
function restrictionDomain(source: SourceInfo): "movie" | "series" | "music" | null {
  return source.app === "radarr" ? "movie" : source.app === "sonarr" ? "series" : source.app === "lidarr" ? "music" : null;
}

export function mapArrReleaseRestriction(
  source: SourceInfo,
  row: Record<string, unknown>
): { rules: ArrRestrictionPayload[]; unsupported?: string } {
  try {
    const domain = restrictionDomain(source);
    if (!domain) throw new Error("source has no supported indexed restriction domain");
    if (
      !Number.isSafeInteger(row.id) ||
      Number(row.id) < 1 ||
      (row.name !== undefined && row.name !== null && typeof row.name !== "string") ||
      typeof row.enabled !== "boolean"
    )
      throw new Error("missing or invalid restriction identity/name/enabled state");
    if (!Array.isArray(row.tags) || row.tags.length > 0)
      throw new Error(
        "tag-scoped or unknown tag bindings are unsupported: donor media tag assignments are not imported"
      );
    if (row.indexerId !== 0)
      throw new Error("indexer-scoped or unknown indexer bindings are unsupported");
    if (
      row.preferred !== undefined &&
      row.preferred !== null &&
      !(Array.isArray(row.preferred) && row.preferred.length === 0)
    )
      throw new Error("legacy preferred-term scores are not safely representable");
    const required = terms(row.required),
      ignored = terms(row.ignored);
    const donorName = typeof row.name === "string" ? row.name.trim() : "";
    const label = donorName || `${source.app} release profile ${String(row.id)}`;
    const rules: ArrRestrictionPayload[] = [];
    for (const [mode, alternatives] of [
      ["require", required],
      ["reject", ignored],
    ] as const) {
      if (!alternatives.length) continue;
      const sourceId = createHash("sha256")
        .update(JSON.stringify([source.app, source.location, row.id, mode]))
        .digest("hex");
      const name = `${label.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 102)} (${mode})`;
      const spec = validateReleaseRestrictionSpec({
        name,
        enabled: row.enabled,
        mode,
        scope: { type: "domain", id: domain },
        alternatives,
        preferenceScore: 0,
      });
      rules.push({ spec, sourceId });
    }
    return { rules };
  } catch (error) {
    return {
      rules: [],
      unsupported: error instanceof Error ? error.message : "unsupported release restriction",
    };
  }
}

/** Validate again on apply: a forged payload cannot broaden a donor rule to another domain. */
export function validateArrRestrictionPayload(
  source: SourceInfo,
  value: unknown
): ArrRestrictionPayload {
  if (!value || typeof value !== "object") throw new Error("invalid donor restriction payload");
  const payload = value as Record<string, unknown>;
  if (typeof payload.sourceId !== "string" || !/^[a-f0-9]{64}$/.test(payload.sourceId))
    throw new Error("invalid donor restriction provenance");
  const spec = validateReleaseRestrictionSpec(payload.spec);
  const domain = restrictionDomain(source);
  if (
    !domain ||
    spec.scope.type !== "domain" ||
    spec.scope.id !== domain ||
    spec.mode === "prefer" ||
    spec.alternatives.some((a) => a.type !== "phrase" || a.value.includes("/"))
  )
    throw new Error("unsupported donor restriction semantics or scope");
  return { spec, sourceId: payload.sourceId };
}
