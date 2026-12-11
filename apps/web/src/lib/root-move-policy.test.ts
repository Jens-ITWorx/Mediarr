import { describe, expect, it } from "vitest";
import type { VideoRootPolicyView } from "@mediarr/contracts/video-root-policy";
import { buildRootMoveApplyPayload, canApplyRootMovePreview, isRootMovePreviewCurrent, rootMoveConfirmationContext, rootMovePreviewPath, rootMoveReviewPath, rootMoveSelection, sameRootOverride, type RootMovePreview } from "./root-move-actions.js";

const policy: VideoRootPolicyView = { resourceRef: "movie:m1", domain: "movie", placement: "split",
  profile: { id: "profile", name: "Profile $& {name}", revision: "profile-revision" },
  slots: [{ key: "main", label: "Main", revision: 3, overrideRootFolderId: "root-b", inheritedRootFolderId: "root-a", effectiveRootFolderId: "root-b", source: "item", pending: false, editable: true }] };
const selection = () => rootMoveSelection("movie:m1", "set", "main", "root-b", policy)!;
const preview = (): RootMovePreview => ({ resourceRef: "movie:m1", previewOnly: true, totalFiles: 0, truncated: false,
  targetRoot: { id: "root-b", label: "Archive", path: "/archive" }, rows: [], override: selection().override!, policyOnly: true });

describe("reviewed root policy selection", () => {
  it("keeps target-only alignment and derives set/clear commands from the current slot revision", () => {
    expect(rootMoveSelection("movie:m1", "align", "", "root-b", null)?.override).toBeUndefined();
    expect(selection().override).toEqual({ slotKey: "main", rootFolderId: "root-b", expectedRevision: 3 });
    const clear = rootMoveSelection("movie:m1", "inherit", "main", "ignored", policy)!;
    expect(clear.targetRootFolderId).toBe("root-a");
    expect(clear.override).toEqual({ slotKey: "main", rootFolderId: null, expectedRevision: 3 });
    expect(rootMoveSelection("movie:other", "set", "main", "root-b", policy)).toBeNull();
    expect(rootMoveSelection("movie:m1", "inherit", "main", "root-b", { ...policy, slots: [{ ...policy.slots[0]!, inheritedRootFolderId: null }] })).toBeNull();
  });
  it("encodes exactly the public command in preview/review URLs and apply bodies", () => {
    const action = { ...selection().override!, pendingMoveToken: "must-not-leave-browser", privateEvidence: "private" };
    for (const path of [rootMovePreviewPath("movie:m1", "root-b", action), rootMoveReviewPath("movie:m1", "root-b", "file", action)]) {
      expect(JSON.parse(new URL(path, "https://example.invalid").searchParams.get("override")!)).toEqual(selection().override);
      expect(path).not.toContain("private");
    }
    expect(buildRootMoveApplyPayload("movie:m1", "root-b", [], action)).toEqual({ resourceRef: "movie:m1", targetRootFolderId: "root-b", files: [], override: selection().override });
  });
  it("admits an explicitly reviewed policy-only action and refuses empty legacy or inconsistent previews", () => {
    const view = preview();
    expect(canApplyRootMovePreview(view, selection())).toBe(true);
    expect(canApplyRootMovePreview({ ...view, transfer: { mode: "unknown", supported: false, reason: "observation-unavailable", requiredBytes: null, availableBytes: null } }, selection())).toBe(true);
    expect(canApplyRootMovePreview({ ...view, policyOnly: false }, selection())).toBe(false);
    const legacy = { ...view };
    delete legacy.override;
    expect(canApplyRootMovePreview(legacy, rootMoveSelection("movie:m1", "align", "", "root-b", null))).toBe(false);
    expect(canApplyRootMovePreview({ ...view, truncated: true }, selection())).toBe(false);
    const changed = { ...view, rows: [{ fileAssetId: "file", currentPath: "/old", proposedPath: "/new", status: "ready" as const, warnings: [] }] };
    expect(canApplyRootMovePreview(changed, selection())).toBe(false);
  });
  it("invalidates preview and confirmation when any reviewed slot/profile/file context changes", () => {
    const old = selection(), view = preview();
    const revised = rootMoveSelection("movie:m1", "set", "main", "root-b", { ...policy, slots: [{ ...policy.slots[0]!, revision: 4 }] })!;
    expect(isRootMovePreviewCurrent(view, revised)).toBe(false);
    expect(sameRootOverride(old.override, revised.override)).toBe(false);
    expect(rootMoveConfirmationContext(old, view, "actor-a")).not.toBe(rootMoveConfirmationContext(old, view, "actor-b"));
    const nextProfile = rootMoveSelection("movie:m1", "set", "main", "root-b", { ...policy, profile: { ...policy.profile!, revision: "changed" } })!;
    expect(rootMoveConfirmationContext(old, view)).not.toBe(rootMoveConfirmationContext(nextProfile, view));
    expect(rootMoveConfirmationContext(old, view)).not.toBe(rootMoveConfirmationContext(old, { ...view, totalFiles: 1 }));
  });
  it("fences pending policy changes and merged secondary slots without affecting recovery action capabilities", () => {
    const pending = rootMoveSelection("movie:m1", "set", "main", "root-b", { ...policy, slots: [{ ...policy.slots[0]!, pending: true }] })!;
    expect(pending.pending).toBe(true);
    expect(canApplyRootMovePreview(preview(), pending)).toBe(false);
    expect(rootMoveSelection("movie:m1", "set", "secondary", "root-b", { ...policy, placement: "merged", slots: [{ ...policy.slots[0]!, key: "secondary", editable: false }] })).toBeNull();
  });
});
