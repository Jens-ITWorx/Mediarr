import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { VideoRootPolicyView } from "@mediarr/contracts/video-root-policy";
import type { RootMoveActionMode, RootMovePreview, RootMoveSelection } from "../lib/root-move-actions.js";

const fixture = vi.hoisted(() => ({
  state: 0, mode: "set" as RootMoveActionMode, slot: "main", target: "root-b", confirmation: null as string | null,
  policy: null as VideoRootPolicyView | null, freshPolicy: null as VideoRootPolicyView | null,
  preview: null as RootMovePreview | null, freshPreview: null as RootMovePreview | null,
  reviewRevision: null as number | null,
  operations: [] as unknown[], freshRole: "admin", authorityReadable: true, policyReads: 0,
  apply: undefined as undefined | ((scope: unknown) => Promise<unknown>),
  operation: undefined as undefined | ((scope: unknown) => Promise<unknown>),
  calls: [] as { path: string; body?: string; method?: string }[],
}));
const semantics = { mode: "normal", allowsDestructive: true };
vi.mock("react", async (original) => ({
  ...await original<Record<string, unknown>>(),
  useState: (initial: unknown) => [[true, fixture.target, fixture.confirmation, null, fixture.mode, fixture.slot][fixture.state++] ?? initial, vi.fn()],
}));
vi.mock("../auth.js", () => ({ useSession: () => ({ isSuccess: true, data: { user: { id: "actor", role: "admin" } },
  refetch: async () => ({ isSuccess: fixture.authorityReadable, data: { user: { id: "actor", role: fixture.freshRole } } }) }) }));
vi.mock("../lib/observe-mode.js", () => ({ useObserveMode: () => ({ isSuccess: true, data: { observe: false }, refetch: async () => ({ isSuccess: fixture.authorityReadable, data: { observe: false } }) }) }));
vi.mock("./WorkspaceDialog.js", () => ({ WorkspaceDialog: ({ children }: { children: ReactNode }) => children }));
vi.mock("../lib/api.js", () => ({ api: async (path: string, options?: { method?: string; body?: string }) => {
  fixture.calls.push({ path, ...options });
  if (path.startsWith("/library/root-move-preview?")) return fixture.freshPreview ?? fixture.preview;
  if (path.startsWith("/library/root-move-review?")) {
    const url = new URL(path, "https://example.invalid");
    const override = JSON.parse(url.searchParams.get("override")!);
    if (fixture.reviewRevision !== null) override.expectedRevision = fixture.reviewRevision;
    const row = fixture.preview!.rows[0]!;
    return { resourceRef: "movie:item", targetRootFolderId: url.searchParams.get("targetRootFolderId"), fileAssetId: row.fileAssetId, override,
      token: "a".repeat(64), row, files: [{ sourcePath: row.currentPath, targetPath: row.proposedPath, sha256: "b".repeat(64), sizeBytes: 1 }] };
  }
  if (path === "/library/root-move-apply") return { queued: [], policyOnly: true };
  if (path.startsWith("/library/rename-")) return {};
  throw new Error(`Unexpected request ${path}`);
} }));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useMutation: (options: { mutationFn: (scope: unknown) => Promise<unknown> }) => {
    if (!fixture.apply) fixture.apply = options.mutationFn; else fixture.operation = options.mutationFn;
    return { isPending: false, mutate: vi.fn() };
  },
  useQuery: ({ queryKey }: { queryKey: unknown[] }) => ({ isSuccess: true, isFetching: false,
    data: queryKey[0] === "ops-mode" ? { semantics }
      : queryKey[0] === "root-folders" ? { rootFolders: [{ id: "root-a", label: "Profile root", path: "/a" }, { id: "root-b", label: "Item root", path: "/b" }] }
      : queryKey[0] === "root-move-policy" ? fixture.policy
      : queryKey[0] === "rename-operations" ? { operations: fixture.operations } : fixture.preview,
    refetch: async () => {
      if (queryKey[0] === "root-move-policy") {
        fixture.policyReads++;
        return { isSuccess: true, data: fixture.freshPolicy ?? fixture.policy };
      }
      return { isSuccess: fixture.authorityReadable, data: { semantics } };
    },
  }),
}));

beforeEach(() => {
  vi.resetModules(); vi.stubGlobal("localStorage", { getItem: () => "en" });
  fixture.state = 0; fixture.mode = "set"; fixture.slot = "main"; fixture.target = "root-b";
  fixture.confirmation = null; fixture.apply = undefined; fixture.operation = undefined;
  fixture.calls = []; fixture.operations = []; fixture.freshRole = "admin"; fixture.authorityReadable = true; fixture.policyReads = 0;
  fixture.freshPolicy = null; fixture.freshPreview = null; fixture.reviewRevision = null;
  fixture.policy = { resourceRef: "movie:item", domain: "movie", placement: "split",
    profile: { id: "profile", name: "Profile $& {name}", revision: "p1" },
    slots: [{ key: "main", label: "Main", revision: 3, overrideRootFolderId: "root-b", inheritedRootFolderId: "root-a", effectiveRootFolderId: "root-b", source: "item", pending: false, editable: true }] };
});
afterEach(() => vi.unstubAllGlobals());

async function render(physical = false) {
  const { rootMoveSelection, rootMoveConfirmationContext } = await import("../lib/root-move-actions.js");
  const selection = rootMoveSelection("movie:item", fixture.mode, fixture.slot, fixture.target, fixture.policy);
  fixture.preview = { resourceRef: "movie:item", previewOnly: true, totalFiles: 0, truncated: false,
    targetRoot: { id: selection?.targetRootFolderId ?? fixture.target, label: "Target $& {label}", path: "/target" },
    rows: physical ? [{ fileAssetId: "file", currentPath: "/old/file", proposedPath: "/target/file", status: "ready", warnings: [] }] : [],
    ...(selection?.override ? { override: selection.override } : {}), policyOnly: !physical,
    transfer: physical ? { mode: "rename", supported: true, reason: null, requiredBytes: null, availableBytes: null }
      : { mode: "unknown", supported: false, reason: "observation-unavailable", requiredBytes: null, availableBytes: null } };
  fixture.confirmation = rootMoveConfirmationContext(selection, fixture.preview, JSON.stringify(["actor", "admin", false, semantics]));
  const { MoveRootFolder } = await import("./MoveRootFolder.js");
  const html = renderToStaticMarkup(createElement(MoveRootFolder, { resourceRef: "movie:item", domain: "movie", title: "Item" }));
  return { html, scope: { selection: selection as RootMoveSelection, preview: fixture.preview, confirmation: fixture.confirmation!, actorId: "actor" } };
}
const submitted = () => fixture.calls.filter((call) => call.path === "/library/root-move-apply");

describe("root policy dialog", () => {
  it("freshly reviews and submits an empty-file set action without physical-transfer claims or private evidence", async () => {
    const { html, scope } = await render();
    expect(html).toContain("Only the reviewed root policy will change");
    expect(html).toContain("Profile $&amp; {name}");
    expect(html).toContain("Target $&amp; {label}");
    expect(html).not.toContain("This transfer is unsupported");
    expect(html).toMatch(/<input[^>]*checked=""/);
    await fixture.apply!(scope);
    expect(fixture.policyReads).toBe(1);
    expect(fixture.calls.some((call) => call.path.startsWith("/library/root-move-review"))).toBe(false);
    expect(JSON.parse(submitted()[0]!.body!)).toEqual({ resourceRef: "movie:item", targetRootFolderId: "root-b", files: [], override: { slotKey: "main", rootFolderId: "root-b", expectedRevision: 3 } });
    expect(JSON.parse(new URL(fixture.calls[0]!.path, "https://example.invalid").searchParams.get("override")!)).toEqual(scope.selection.override);
  });
  it("clears the override with null while aligning to the concrete inherited target", async () => {
    fixture.mode = "inherit";
    const { scope } = await render();
    await fixture.apply!(scope);
    expect(JSON.parse(submitted()[0]!.body!)).toEqual({ resourceRef: "movie:item", targetRootFolderId: "root-a", files: [], override: { slotKey: "main", rootFolderId: null, expectedRevision: 3 } });
  });
  it("renders the inherited-policy confirmation in Dutch without translating profile or root labels", async () => {
    vi.stubGlobal("localStorage", { getItem: () => "nl" });
    const { loadUiCatalog } = await import("../i18n/messages.js"); await loadUiCatalog();
    fixture.mode = "inherit";
    const { html, scope } = await render();
    expect(html).toContain("De itemoverschrijving wordt verwijderd");
    expect(html).toContain("Beoordeeld hoofdmapbeleid toepassen");
    expect(html).toContain("Profile $&amp; {name}");
    expect(html).toContain("Target $&amp; {label}");
    await fixture.apply!(scope);
    expect(JSON.parse(submitted()[0]!.body!).override).toEqual({ slotKey: "main", rootFolderId: null, expectedRevision: 3 });
  });
  it("refuses a revision change before any apply or per-file review", async () => {
    const { scope } = await render();
    fixture.freshPolicy = { ...fixture.policy!, slots: [{ ...fixture.policy!.slots[0]!, revision: 4 }] };
    await expect(fixture.apply!(scope)).rejects.toThrow("root policy, slot revision");
    expect(fixture.calls).toEqual([]);
  });
  it("binds every physical file review and the apply payload to the same selected override", async () => {
    const { scope } = await render(true);
    await fixture.apply!(scope);
    const reviewed = fixture.calls.find((call) => call.path.startsWith("/library/root-move-review?"))!;
    expect(JSON.parse(new URL(reviewed.path, "https://example.invalid").searchParams.get("override")!)).toEqual(scope.selection.override);
    expect(JSON.parse(submitted()[0]!.body!)).toEqual({ resourceRef: "movie:item", targetRootFolderId: "root-b", files: [{ fileAssetId: "file", token: "a".repeat(64) }], override: scope.selection.override });
  });
  it("rejects a per-file review whose override revision differs from the confirmed action", async () => {
    const { scope } = await render(true); fixture.reviewRevision = 4;
    await expect(fixture.apply!(scope)).rejects.toThrow("file changed");
    expect(submitted()).toEqual([]);
  });
  it("refuses changed preview evidence even when the selected root and revision still match", async () => {
    const { scope } = await render();
    fixture.freshPreview = { ...fixture.preview!, totalFiles: 1 };
    await expect(fixture.apply!(scope)).rejects.toThrow("root policy, slot revision");
    expect(submitted()).toEqual([]);
  });
  it("keeps resume and cancel available while pending policy work fences new applies", async () => {
    fixture.policy!.slots[0]!.pending = true;
    fixture.operations = [{ planId: "pending-plan", status: "needs_review", rootMove: { targetRootFolderId: "root-b", targetRootPath: "/b" }, files: [], error: null }];
    const { html, scope } = await render();
    expect(html).toMatch(/<input[^>]*disabled=""/);
    const buttons = [...html.matchAll(/<button([^>]*)>([\s\S]*?)<\/button>/g)];
    for (const label of ["Resume", "Cancel"]) {
      const button = buttons.find((entry) => entry[2]!.includes(label));
      expect(button).toBeDefined(); expect(button![1]).not.toContain('disabled=""');
    }
    await fixture.operation!({ action: "resume", planId: "pending-plan" });
    expect(fixture.calls[0]!.path).toBe("/library/rename-resume");
    await expect(fixture.apply!(scope)).rejects.toThrow("root policy, slot revision");
    expect(submitted()).toEqual([]);
  });
  it("disables merged secondary slot policy edits and explains the primary-slot scope", async () => {
    fixture.policy!.placement = "merged"; fixture.policy!.slots[0]!.editable = false;
    const { html } = await render();
    expect(html).toContain("all variants move together");
    expect(html).toMatch(/<option[^>]*value="main"[^>]*disabled=""/);
    expect(html).not.toContain("Apply reviewed root policy");
  });
  it("rechecks current administrator access before posting a policy change", async () => {
    const { scope } = await render(); fixture.freshRole = "user";
    await expect(fixture.apply!(scope)).rejects.toThrow("verified administrator access");
    expect(fixture.calls).toEqual([]);
  });
  it("refuses failed authority refreshes even when stale administrator data remains cached", async () => {
    const { scope } = await render(); fixture.authorityReadable = false;
    await expect(fixture.apply!(scope)).rejects.toThrow("verified administrator access");
    expect(fixture.calls).toEqual([]);
  });
});
