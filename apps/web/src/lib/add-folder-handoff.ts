export type AddFolderIdentity = {
  domain: "movie" | "series";
  tmdbId: string;
  title: string;
  year: number | null;
};

export type AddFolderHandoff = {
  importRoot: string;
  importFolder: string;
  importDomain: AddFolderIdentity["domain"];
  importIdentity: string;
};

/** Bind the post-Add Workbench target to the exact observed folder and picked metadata identity. */
export function createAddFolderHandoff(input: {
  rootId: string;
  relativeFolder: string;
  identity: AddFolderIdentity;
  evidenceIdentity: AddFolderIdentity;
}): AddFolderHandoff | null {
  const { rootId, relativeFolder, identity, evidenceIdentity } = input;
  if (
    !rootId ||
    !relativeFolder ||
    relativeFolder.startsWith("/") ||
    relativeFolder.split(/[\\/]/).includes("..")
  )
    return null;
  if (JSON.stringify(identity) !== JSON.stringify(evidenceIdentity)) return null;
  return {
    importRoot: rootId,
    importFolder: relativeFolder,
    importDomain: identity.domain,
    importIdentity: JSON.stringify([
      identity.domain,
      identity.tmdbId,
      identity.title,
      identity.year,
    ]),
  };
}

export function isAddFolderHandoffCurrent(
  handoff: AddFolderHandoff,
  scope: { rootId: string; relativeFolder: string; identity: AddFolderIdentity }
): boolean {
  return (
    handoff.importRoot === scope.rootId &&
    handoff.importFolder === scope.relativeFolder &&
    handoff.importDomain === scope.identity.domain &&
    handoff.importIdentity ===
      JSON.stringify([
        scope.identity.domain,
        scope.identity.tmdbId,
        scope.identity.title,
        scope.identity.year,
      ])
  );
}
