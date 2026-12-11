/** Item/slot root policy presentation. No pending execution token crosses this boundary. */
export interface RootOverrideAction {
  slotKey: string;
  rootFolderId: string | null;
  expectedRevision: number;
}
export interface VideoRootPolicyView {
  resourceRef: string;
  domain: "movie" | "series";
  placement: "split" | "merged";
  profile: { id: string; name: string; revision: string } | null;
  slots: {
    key: string;
    label: string;
    revision: number;
    overrideRootFolderId: string | null;
    inheritedRootFolderId: string | null;
    effectiveRootFolderId: string | null;
    source: "profile" | "item";
    pending: boolean;
    editable: boolean;
  }[];
}
