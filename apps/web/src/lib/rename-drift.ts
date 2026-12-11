/** FS031 — summarise a rename preview into "which files no longer follow the naming scheme". */

export interface RenameDriftInputRow {
  fileAssetId: string;
  currentPath: string;
  proposedPath: string | null;
  status: "ready" | "unchanged" | "needs_review";
}

export interface RenameDriftSummary {
  total: number;
  /** files whose path differs from the scheme and can be renamed */
  drifted: number;
  /** files the scheme cannot place without a review */
  review: number;
  /** the preview was capped by the server: counts cover only the rows it returned */
  truncated: boolean;
  rows: {
    fileAssetId: string;
    status: "ready" | "needs_review";
    currentName: string;
    proposedName: string | null;
  }[];
  hiddenRows: number;
}

const baseName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

export function renameDriftSummary(
  preview: { totalFiles: number; rows: RenameDriftInputRow[]; truncated: boolean },
  limit = 10
): RenameDriftSummary {
  const off = preview.rows.filter((row) => row.status !== "unchanged");
  const rows = off.slice(0, limit).map((row) => {
    const currentName = baseName(row.currentPath);
    const proposedName = row.proposedPath ? baseName(row.proposedPath) : null;
    return {
      fileAssetId: row.fileAssetId,
      status: row.status === "ready" ? ("ready" as const) : ("needs_review" as const),
      // a move between folders keeps the name: then the whole target path is what differs
      currentName: proposedName === currentName && row.proposedPath ? row.currentPath : currentName,
      proposedName: proposedName === currentName && row.proposedPath ? row.proposedPath : proposedName,
    };
  });
  return {
    total: preview.totalFiles,
    drifted: preview.rows.filter((row) => row.status === "ready").length,
    review: preview.rows.filter((row) => row.status === "needs_review").length,
    truncated: preview.truncated,
    rows,
    hiddenRows: Math.max(0, off.length - rows.length),
  };
}
