/**
 * ST111: the concrete, copyable steps for applying an update — only when the release source
 * publishes the exact image reference (the server already rejected anything that is not a plain
 * OCI reference). Without one there is no tag to put in a command, and the UI says so instead of
 * inventing `latest`.
 */
export interface UpdateCommandSet {
  /** fetch the exact image */
  pull: string;
  /** compose: after setting `image:` of the service to the reference */
  compose: string;
  /** Unraid: the value for the container's Repository field */
  unraidRepository: string;
}

export function updateCommands(image: string | null | undefined): UpdateCommandSet | null {
  if (!image) return null;
  return {
    pull: `docker pull ${image}`,
    compose: "docker compose up -d",
    unraidRepository: image,
  };
}

/** ST112: whether the way back after an update can be shown, and how urgent the backup is. */
export function rollbackAdvice(
  rollback: { previousVersion: string; backupSchemaVersion: string } | null | undefined,
  currentSchemaVersion: string
): { kind: "none" } | { kind: "sameSchema" | "schemaChanged"; previousVersion: string } {
  if (!rollback) return { kind: "none" };
  return {
    kind: rollback.backupSchemaVersion === currentSchemaVersion ? "sameSchema" : "schemaChanged",
    previousVersion: rollback.previousVersion,
  };
}
