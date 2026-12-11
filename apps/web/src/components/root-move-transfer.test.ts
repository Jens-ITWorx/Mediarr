import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { RootMoveTransfer } from "@mediarr/contracts/list-responses";

const fixture = vi.hoisted(() => ({
  state: 0,
  confirmation: null as string | null,
  transfer: undefined as RootMoveTransfer | undefined,
  apply: undefined as undefined | ((scope: unknown) => Promise<unknown>),
}));
vi.mock("react", async (original) => ({
  ...await original<Record<string, unknown>>(),
  useState: (initial: unknown) => [[true, "root-b", fixture.confirmation, null][fixture.state++] ?? initial, vi.fn()],
}));
vi.mock("../auth.js", () => ({ useSession: () => ({ isSuccess: true, data: { user: { role: "admin" } } }) }));
vi.mock("../lib/observe-mode.js", () => ({ useObserveMode: () => ({ isSuccess: true, data: { observe: false } }) }));
vi.mock("./WorkspaceDialog.js", () => ({ WorkspaceDialog: ({ children }: { children: ReactNode }) => children }));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useMutation: (options: { mutationFn: (scope: unknown) => Promise<unknown> }) => {
    fixture.apply ??= options.mutationFn;
    return { isPending: false, mutate: vi.fn() };
  },
  useQuery: ({ queryKey }: { queryKey: string[] }) => queryKey[0] === "root-move-policy" ? { isSuccess: false, data: undefined } : ({
    isSuccess: true, isFetching: false,
    data: queryKey[0] === "ops-mode" ? { semantics: { mode: "normal", allowsDestructive: true } }
      : queryKey[0] === "root-folders" ? { rootFolders: [] }
      : queryKey[0] === "rename-operations" ? { operations: [] }
      : { resourceRef: "movie:fixture", targetRoot: { id: "root-b", label: "Opaque $& {target}", path: "/target" },
        totalFiles: 1, truncated: false, transfer: fixture.transfer,
        rows: [{ fileAssetId: "file", status: "ready", currentPath: "/source/file", proposedPath: "/target/file", warnings: [] }] },
  }),
}));

beforeEach(() => {
  vi.resetModules();
  fixture.state = 0;
  fixture.confirmation = null;
  fixture.apply = undefined;
  fixture.transfer = undefined;
  vi.stubGlobal("localStorage", { getItem: () => "en" });
});
afterEach(() => vi.unstubAllGlobals());

const markup = async (transfer: RootMoveTransfer) => {
  const { RootMoveTransferNotice } = await import("./RootMoveTransferNotice.js");
  return renderToStaticMarkup(createElement(RootMoveTransferNotice, { transfer }));
};

describe("root-move transfer presentation and confirmation", () => {
  it("shows copy observations with no reservation guarantee", async () => {
    const html = await markup({ mode: "copy", requiredBytes: 1500, availableBytes: 4000, supported: true, reason: null });
    expect(html).toMatch(/Estimated copy size: 1[.,]5 kB/);
    expect(html).toContain("observed target space: 4 kB");
    expect(html).toContain("not a reservation or an allocation guarantee");
  });
  it("does not claim copy allocation data for a same-filesystem rename", async () => {
    const html = await markup({ mode: "rename", requiredBytes: null, availableBytes: null, supported: true, reason: null });
    expect(html).toContain("Same filesystem");
    expect(html).not.toContain("Estimated copy size");
  });
  it("explains pooled/FUSE uncertainty in Dutch without inventing available space", async () => {
    vi.stubGlobal("localStorage", { getItem: () => "nl" });
    const { loadUiCatalog } = await import("../i18n/messages.js");
    await loadUiCatalog();
    const html = await markup({ mode: "copy", requiredBytes: 1500, availableBytes: null, supported: false, reason: "unsupported-filesystem" });
    expect(html).toContain("waargenomen doelruimte: Niet beschikbaar");
    expect(html).toContain("gepoolde of FUSE-bestandssystemen");
    expect(html).toContain("geen reservering of toewijzingsgarantie");
    expect(html).toContain("Bevestigen en verplaatsen zijn niet beschikbaar");
  });
  it.each(["incomplete-preview", "linux-required", "unsupported-filesystem", "observation-unavailable"] as const)("fences confirmation, apply and the mutation for %s", async (reason) => {
    fixture.transfer = { mode: "unknown", requiredBytes: null, availableBytes: null, supported: false, reason };
    const { rootMoveSelection, rootMoveConfirmationContext } = await import("../lib/root-move-actions.js");
    fixture.confirmation = rootMoveConfirmationContext(rootMoveSelection("movie:fixture", "align", "", "root-b", null), { resourceRef: "movie:fixture", previewOnly: true, targetRoot: { id: "root-b", label: "Opaque $& {target}", path: "/target" }, totalFiles: 1, truncated: false, ...(fixture.transfer ? { transfer: fixture.transfer } : {}), rows: [{ fileAssetId: "file", status: "ready", currentPath: "/source/file", proposedPath: "/target/file", warnings: [] }] }, JSON.stringify([undefined, "admin", false, { mode: "normal", allowsDestructive: true }]));
    const { MoveRootFolder } = await import("./MoveRootFolder.js");
    const html = renderToStaticMarkup(createElement(MoveRootFolder, { resourceRef: "movie:fixture", domain: "movie", title: "Fixture" }));
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*disabled=""/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>[\s\S]*?Move 1 file/);
    await expect(fixture.apply!({ preview: { transfer: fixture.transfer } })).rejects.toThrow("This transfer is unsupported");
  });
  it("allows reviewed supported copies with verified write authority", async () => {
    fixture.transfer = { mode: "copy", requiredBytes: 1500, availableBytes: 4000, supported: true, reason: null };
    const { rootMoveSelection, rootMoveConfirmationContext } = await import("../lib/root-move-actions.js");
    fixture.confirmation = rootMoveConfirmationContext(rootMoveSelection("movie:fixture", "align", "", "root-b", null), { resourceRef: "movie:fixture", previewOnly: true, targetRoot: { id: "root-b", label: "Opaque $& {target}", path: "/target" }, totalFiles: 1, truncated: false, ...(fixture.transfer ? { transfer: fixture.transfer } : {}), rows: [{ fileAssetId: "file", status: "ready", currentPath: "/source/file", proposedPath: "/target/file", warnings: [] }] }, JSON.stringify([undefined, "admin", false, { mode: "normal", allowsDestructive: true }]));
    const { MoveRootFolder } = await import("./MoveRootFolder.js");
    const html = renderToStaticMarkup(createElement(MoveRootFolder, { resourceRef: "movie:fixture", domain: "movie", title: "Fixture" }));
    expect(html).toMatch(/<input[^>]*type="checkbox"[^>]*checked=""/);
    expect(html).not.toMatch(/<input[^>]*disabled=""/);
    expect(html).not.toMatch(/<button[^>]*disabled=""/);
    expect(html).toContain("Opaque $&amp; {target}");
  });
  it("keeps older previews compatible while honoring an explicit refusal", async () => {
    const { rootMoveTransferAllowed } = await import("./RootMoveTransferNotice.js");
    expect(rootMoveTransferAllowed(undefined)).toBe(true);
    expect(rootMoveTransferAllowed({ mode: "rename", requiredBytes: null, availableBytes: null, supported: true, reason: null })).toBe(true);
    expect(rootMoveTransferAllowed({ mode: "unknown", requiredBytes: null, availableBytes: null, supported: false, reason: "observation-unavailable" })).toBe(false);
  });
});
