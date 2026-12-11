import { validateSizeLimit, type SizeLimit } from "@mediarr/release-engine";
import { mapQualityName } from "./mapping.js";

function record(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`${context} must be an object`);
  return value as Record<string, unknown>;
}

function quality(value: unknown, context: string) {
  const row = record(value, context);
  if (!Number.isSafeInteger(row.id) || (row.id as number) < 0)
    throw new Error(`${context} has an invalid quality.id`);
  if (typeof row.name !== "string" || !row.name.trim())
    throw new Error(`${context} has no canonical quality.name`);
  return { id: row.id as number, name: row.name, mapped: mapQualityName(row.name) };
}

/** Only for an explicitly reviewed native adaptation; never a donor-parity converter. */
export function convertArrSizePolicy(
  profile: Record<string, unknown>,
  definitions: Record<string, unknown>[] | null
): { sizeLimits: Record<string, SizeLimit>; evidence: unknown; notes: string[] } {
  if (!Array.isArray(definitions) || !definitions.length)
    throw new Error(
      "Quality definitions are unavailable or empty; native size adaptation is blocked"
    );
  if (!Array.isArray(profile.items)) throw new Error("Profile items must be an array");
  const byId = new Map<number, Record<string, unknown>>();
  for (const value of definitions) {
    const row = record(value, "Quality definition");
    const leaf = quality(row.quality, "Quality definition");
    if (byId.has(leaf.id))
      throw new Error(`Ambiguous duplicate definition for quality.id ${leaf.id}`);
    byId.set(leaf.id, row);
  }
  const sizeLimits: Record<string, SizeLimit> = {};
  const rawDefinitions: unknown[] = [];
  const notes = [
    "Explicit native-reviewed adaptation, not exact Radarr/Sonarr parity: MiB/min bounds use verified release runtime and coverage; missing size/runtime is rejected, without donor defaults or special-release bypasses.",
    "Native preferred-rate distance and ranking priority replace donor 200 MiB rounding, series-runtime preference and donor tie-break order; fractional byte boundary behavior can differ.",
  ];
  const seenIds = new Set<number>();
  const visitLeaf = (value: unknown, groupAllowed?: boolean) => {
    const item = record(value, "Profile quality");
    if (item.items !== undefined && !(Array.isArray(item.items) && item.items.length === 0))
      throw new Error("Nested quality groups are unsupported");
    if (item.allowed !== undefined && typeof item.allowed !== "boolean")
      throw new Error("Invalid quality allowed flag");
    if (groupAllowed !== undefined && item.allowed !== undefined && item.allowed !== groupAllowed)
      throw new Error("Conflicting group/leaf allowed flags");
    const leaf = quality(item.quality, "Profile quality");
    if (seenIds.has(leaf.id)) throw new Error(`Ambiguous duplicate profile quality.id ${leaf.id}`);
    seenIds.add(leaf.id);
    if (!(item.allowed ?? groupAllowed ?? false)) return;
    if (!leaf.mapped) throw new Error(`Unsupported allowed quality ${leaf.name}`);
    const definition = byId.get(leaf.id);
    if (!definition)
      throw new Error(`Missing definition for allowed quality ${leaf.name} (${leaf.id})`);
    const source = quality(definition.quality, "Quality definition");
    if (source.mapped !== leaf.mapped)
      throw new Error(
        `Canonical quality name mismatch for quality.id ${leaf.id}: ${leaf.name} / ${source.name}`
      );
    const values: Record<string, number | null> = {};
    for (const field of ["minSize", "maxSize", "preferredSize"] as const) {
      const value = definition[field];
      if (value !== null && (typeof value !== "number" || !Number.isFinite(value) || value < 0))
        throw new Error(
          `Invalid or missing ${field} for ${leaf.name}; expected finite nonnegative number or null`
        );
      values[field] = value as number | null;
    }
    const limit = validateSizeLimit({
      unit: "MiB/min",
      ...(values.minSize === null ? {} : { min: values.minSize }),
      ...(values.maxSize === null || values.maxSize === 0 ? {} : { max: values.maxSize }),
      ...(values.preferredSize === null ? {} : { preferred: values.preferredSize }),
    });
    const existing = sizeLimits[leaf.mapped];
    if (existing && JSON.stringify(existing) !== JSON.stringify(limit))
      throw new Error(`Incompatible size definitions collapse to native quality ${leaf.mapped}`);
    sizeLimits[leaf.mapped] = limit;
    if (values.preferredSize === null)
      notes.push(
        `${leaf.name}: null donor preferredSize becomes neutral native size preference instead of larger-is-better.`
      );
    rawDefinitions.push({
      quality: { id: source.id, name: source.name },
      profileQuality: { id: leaf.id, name: leaf.name },
      definitionId: definition.id ?? null,
      definitionTitle: definition.title ?? null,
      nativeQuality: leaf.mapped,
      ...values,
    });
  };
  for (const value of profile.items) {
    const item = record(value, "Profile item");
    if (item.allowed !== undefined && typeof item.allowed !== "boolean")
      throw new Error("Invalid group allowed flag");
    if (
      item.items !== undefined &&
      !(Array.isArray(item.items) && item.items.length === 0 && item.quality)
    ) {
      if (!Array.isArray(item.items) || !item.items.length)
        throw new Error("Quality group items must be a nonempty array");
      for (const child of item.items) visitLeaf(child, item.allowed as boolean | undefined);
    } else visitLeaf(item);
  }
  if (!Object.keys(sizeLimits).length)
    throw new Error("Profile has no allowed mapped quality definitions");
  return {
    sizeLimits,
    evidence: {
      semantics: "native-reviewed",
      donorParity: false,
      unit: "MiB/min",
      definitions: rawDefinitions,
    },
    notes,
  };
}
