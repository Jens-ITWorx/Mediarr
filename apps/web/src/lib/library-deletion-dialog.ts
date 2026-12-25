/**
 * The deletion dialog blocks a second confirmation while a request may already have applied
 * (`uncertain`). Closing the dialog ends that: reopening fetches a fresh review, and its revision
 * check refuses a deletion against a state that already changed.
 */
export interface DeletionDialogState<Result> {
  open: boolean;
  result: Result | null;
  uncertain: boolean;
}

export function closedDeletionDialog<Result>(): DeletionDialogState<Result> {
  return { open: false, result: null, uncertain: false };
}

export function deletionConfirmBlocked(input: {
  reviewed: boolean;
  available: boolean;
  canMutate: boolean;
  finished: boolean;
  uncertain: boolean;
}): boolean {
  return !input.reviewed || !input.available || !input.canMutate || input.finished || input.uncertain;
}
