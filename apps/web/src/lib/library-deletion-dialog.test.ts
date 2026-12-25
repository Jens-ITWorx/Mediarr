import { describe, expect, it } from "vitest";
import { closedDeletionDialog, deletionConfirmBlocked } from "./library-deletion-dialog.js";

describe("library deletion dialog", () => {
  const ready = { reviewed: true, available: true, canMutate: true, finished: false, uncertain: false };

  it("blocks a second confirmation while the outcome is uncertain", () => {
    expect(deletionConfirmBlocked(ready)).toBe(false);
    expect(deletionConfirmBlocked({ ...ready, uncertain: true })).toBe(true);
  });

  it("clears the uncertain state when the dialog closes, so a fresh review can be confirmed", () => {
    const closed = closedDeletionDialog<string>();
    expect(closed).toEqual({ open: false, result: null, uncertain: false });
    expect(deletionConfirmBlocked({ ...ready, uncertain: closed.uncertain })).toBe(false);
  });

  it("blocks without a review, an available mode, runtime authority, or after a result", () => {
    expect(deletionConfirmBlocked({ ...ready, reviewed: false })).toBe(true);
    expect(deletionConfirmBlocked({ ...ready, available: false })).toBe(true);
    expect(deletionConfirmBlocked({ ...ready, canMutate: false })).toBe(true);
    expect(deletionConfirmBlocked({ ...ready, finished: true })).toBe(true);
  });
});
