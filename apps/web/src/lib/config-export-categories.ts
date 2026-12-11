/**
 * ST125: the configuration export, narrowed to the categories the operator ticked. The server
 * always builds the full bundle (secrets are references, never values); the browser keeps only the
 * chosen sections. Import already treats a missing section as "nothing to change".
 */
export const CONFIG_EXPORT_CATEGORIES = [
  "qualityProfiles",
  "customFormats",
  "delayProfile",
  "naming",
  "indexers",
  "downloadClients",
] as const;

export type ConfigExportCategory = (typeof CONFIG_EXPORT_CATEGORIES)[number];

export function selectConfigBundle(
  bundle: Record<string, unknown>,
  selected: ReadonlySet<ConfigExportCategory>
): Record<string, unknown> {
  const known = new Set<string>(CONFIG_EXPORT_CATEGORIES);
  return Object.fromEntries(
    Object.entries(bundle).filter(
      ([key]) => !known.has(key) || selected.has(key as ConfigExportCategory)
    )
  );
}

/**
 * Profiles refer to custom formats by name: exporting profiles without their formats only imports
 * cleanly where formats with those names already exist, so the UI says so.
 */
export function exportSelectionWarning(selected: ReadonlySet<ConfigExportCategory>): "profilesWithoutFormats" | null {
  return selected.has("qualityProfiles") && !selected.has("customFormats") ? "profilesWithoutFormats" : null;
}

/** ST109: the backup file an import made, as a name the operator can find under Backups. */
export function backupFileName(backupPath: unknown): string | null {
  if (typeof backupPath !== "string" || !backupPath.trim()) return null;
  return backupPath.split(/[\\/]/).filter(Boolean).at(-1) ?? null;
}
