import {
  buildAddRepresentationSelection,
  isAddRepresentationSelectionReady,
  type AddRepresentationProfileSummary,
} from "./add-representation-profile.js";

export type EditRepresentationRecoveryState = "ready" | "reload" | "review";

export function hasEditRepresentationAssignmentChanged(
  reviewedAssignment: string | null | undefined,
  currentAssignment: string | null | undefined
): boolean {
  return (
    reviewedAssignment !== undefined &&
    currentAssignment !== undefined &&
    reviewedAssignment !== currentAssignment
  );
}

export function isEditRepresentationSaveReady(input: {
  itemReady: boolean;
  referencesReady: boolean;
  queriesPending: boolean;
  queriesFailed: boolean;
  canMutate: boolean;
  pending: boolean;
  recoveryState: EditRepresentationRecoveryState;
  selectedProfileId: string;
  selectedProfileSelectable: boolean;
  inheritedDefaultSelectable: boolean;
}): boolean {
  return (
    input.itemReady &&
    input.canMutate &&
    !input.pending &&
    input.recoveryState === "ready" &&
    isAddRepresentationSelectionReady({
      referencesReady: input.referencesReady,
      queriesPending: input.queriesPending,
      queriesFailed: input.queriesFailed,
      selectedProfileId: input.selectedProfileId,
      selectedProfileSelectable: input.selectedProfileSelectable,
      inheritedDefaultSelectable: input.inheritedDefaultSelectable,
    })
  );
}

export function buildEditRepresentationRequest(
  selectedProfileId: string,
  expectedCurrentRepresentationProfileId: string | null,
  summaries: readonly AddRepresentationProfileSummary[]
): {
  representationProfileId: string | null;
  expectedRepresentationProfileUpdatedAt?: string;
  expectedCurrentRepresentationProfileId: string | null;
} {
  return {
    ...buildAddRepresentationSelection(selectedProfileId, summaries),
    expectedCurrentRepresentationProfileId,
  };
}

export function editRepresentationRecoveryState(
  status: number | undefined
): EditRepresentationRecoveryState {
  return status === 400 || status === 409 ? "reload" : "ready";
}
