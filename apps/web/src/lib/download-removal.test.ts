import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";

const session = vi.hoisted(() => ({ role: "admin" as string | null }));
vi.mock("../auth.js", () => ({
  useSession: () => ({ data: session.role ? { user: { role: session.role } } : undefined }),
}));
vi.mock("./observe-mode.js", () => ({ useObserveMode: () => ({ mutationsAllowed: true }) }));

const {
  DEFAULT_DOWNLOAD_REMOVAL,
  canRemoveFromClient,
  downloadRemovalQuestion,
  downloadRemovalSummary,
  readDownloadRemovalReceipt,
} = await import("./download-removal.js");
const { DownloadRemoveControl } = await import("../components/DownloadRemoveControl.js");

describe("download removal", () => {
  it("never defaults to deleting data", () => {
    expect(DEFAULT_DOWNLOAD_REMOVAL.deleteData).toBe(false);
  });

  it("offers removal only for grabs that may still hold a client job", () => {
    for (const status of ["sent", "downloading", "completed", "dispatch_unknown", "reconciliation_required"])
      expect(canRemoveFromClient(status)).toBe(true);
    for (const status of ["pending", "dispatching", "imported", "failed", "abandoned", null, undefined])
      expect(canRemoveFromClient(status)).toBe(false);
  });

  it("accepts only a well-formed receipt for the same download", () => {
    const receipt = { grabId: "g1", outcome: "removed", blocklisted: true, search: "queued" };
    expect(readDownloadRemovalReceipt(receipt, "g1")).toEqual(receipt);
    expect(() => readDownloadRemovalReceipt(receipt, "g2")).toThrow();
    expect(() => readDownloadRemovalReceipt({ ...receipt, outcome: "maybe" }, "g1")).toThrow();
    expect(() => readDownloadRemovalReceipt({ ...receipt, search: 1 }, "g1")).toThrow();
    expect(() => readDownloadRemovalReceipt(null, "g1")).toThrow();
  });

  it("asks a sharper question when the data is deleted", () => {
    const plain = downloadRemovalQuestion("Some.Release", { ...DEFAULT_DOWNLOAD_REMOVAL, deleteData: false });
    const data = downloadRemovalQuestion("Some.Release", { ...DEFAULT_DOWNLOAD_REMOVAL, deleteData: true });
    expect(plain).toContain("Some.Release");
    expect(data).toContain("Some.Release");
    expect(data).toMatch(/cannot be recovered/);
    expect(plain).not.toMatch(/cannot be recovered/);
  });

  it("says what happened, including a client that was not changed", () => {
    expect(downloadRemovalSummary({ grabId: "g", outcome: "removed", blocklisted: true, search: "queued" })).toEqual([
      "Removed from the download client.",
      "The release is blocked.",
      "A new search is queued.",
    ]);
    const local = downloadRemovalSummary({ grabId: "g", outcome: "local_only", blocklisted: false, search: "suppressed" });
    expect(local[0]).toMatch(/download client was not changed/);
    expect(local[1]).toMatch(/No new search/);
    expect(downloadRemovalSummary({ grabId: "g", outcome: "not_in_client", blocklisted: false, search: "not_requested" })).toHaveLength(1);
  });

  it("shows the control to administrators only", () => {
    const render = () =>
      renderToStaticMarkup(
        createElement(QueryClientProvider, { client: new QueryClient() }, createElement(DownloadRemoveControl, { grabId: "g", title: "Some.Release" }))
      );
    session.role = "admin";
    expect(render()).toContain("Remove from client…");
    session.role = "user";
    expect(render()).toBe("");
  });
});
