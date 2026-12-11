import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { DownloadMoveReceiptFacts } from "../components/DownloadMoveCompleted.js";
import {
  downloadMovePath,
  readDownloadMoveFolders,
  readDownloadMoveReceipt,
  readDownloadMoveReview,
  readDownloadMoveRoots,
  safeDownloadRelative,
  settleDownloadMoveFlow,
} from "./download-move-completed.js";
const id = "11111111-2222-4333-8444-555555555555",
  operationId = "22222222-2222-4333-8444-555555555555",
  external = "a".repeat(40),
  revision = "a".repeat(64),
  now = Date.parse("2026-11-16T14:00:00.000Z"),
  target = { rootId: "downloads", relativePath: "complete" };
function preview() {
  return {
    clientId: id,
    externalId: external,
    mode: "relocate-now",
    enabled: true,
    target,
    state: "ready",
    blockedReason: null,
    reviewToken: id,
    revision,
    expiresAt: "2026-11-16T14:02:00.000Z",
    effect: "move-completed-data-now",
    proof: {
      namespace: "configured-client-path-mapping",
      localFolder: "existing-directory-at-review",
      remoteWriteability: "not-proven",
      futureFilesystemState: "not-proven",
    },
    requiresConfirmation: true,
  };
}
function receipt() {
  return {
    operationId,
    clientId: id,
    externalId: external,
    mode: "relocate-now",
    outcome: "acknowledged",
    confirmedNativeState: false,
    bytesMoved: "not-certified",
    automaticRetry: false,
  };
}
it("accepts only exact registered download/import roots and root-relative folder selections", () => {
  expect(
    readDownloadMoveRoots({ roots: [{ id: "downloads", kind: "downloads" }], allowTargets: false })
      ?.allowTargets
  ).toBe(false);
  expect(
    readDownloadMoveRoots({ roots: [{ id: "library", kind: "library" }], allowTargets: true })
  ).toBeNull();
  expect(
    readDownloadMoveRoots({
      roots: [
        { id: "downloads", kind: "downloads" },
        { id: "downloads", kind: "import" },
      ],
      allowTargets: true,
    })
  ).toBeNull();
  for (const value of [
    "/host/path",
    "C:/host",
    "../private",
    "folder/../private",
    "\\server/share",
    "folder\nsecret",
  ])
    expect(safeDownloadRelative(value)).toBe(false);
  expect(safeDownloadRelative("")).toBe(true);
  expect(safeDownloadRelative("complete/films")).toBe(true);
  expect(downloadMovePath(id, "value/with?separator")).toContain("value%2Fwith%3Fseparator");
  expect(downloadMovePath("../invalid", external)).toBeNull();
});
it("checks the current browse root, parent, direct child membership and forward cursor without inferring no folders from an empty page", () => {
  const value = {
    rootId: "downloads",
    relativePath: "complete",
    parent: "",
    entries: [{ name: "Films", relativePath: "complete/Films" }],
    nextOffset: 200,
    selectable: true,
    blockedReason: null,
    proof: { namespace: "configured-client-path-mapping", remoteWriteability: "not-proven" },
  };
  expect(readDownloadMoveFolders(value, "downloads", "complete", 0)).not.toBeNull();
  expect(
    readDownloadMoveFolders({ ...value, entries: [] }, "downloads", "complete", 0)?.nextOffset
  ).toBe(200);
  for (const change of [
    { rootId: "other" },
    { parent: "outside" },
    { nextOffset: 0 },
    { entries: [{ name: "Films", relativePath: "other/Films" }] },
    { entries: [{ name: "Films", relativePath: "complete/deeper/Films" }] },
    { selectable: false },
  ])
    expect(readDownloadMoveFolders({ ...value, ...change }, "downloads", "complete", 0)).toBeNull();
});
it("binds a fresh private review to this job, exact target and explicit native effect", () => {
  expect(readDownloadMoveReview(preview(), id, external, true, target, now)).not.toBeNull();
  for (const change of [
    { externalId: "b".repeat(40) },
    { clientId: operationId },
    { target: { ...target, relativePath: "other" } },
    { effect: "configure-future-completion" },
    { proof: null },
    { reviewToken: null },
    { expiresAt: "2026-11-16T13:59:00.000Z" },
    { expiresAt: "2026-11-16T14:10:00.000Z" },
  ])
    expect(
      readDownloadMoveReview({ ...preview(), ...change }, id, external, true, target, now)
    ).toBeNull();
});
it("allows a reviewed supported future disable without a fabricated folder proof, and never promotes held evidence", () => {
  const value = {
    ...preview(),
    mode: "after-completion",
    enabled: false,
    target: null,
    effect: "configure-future-completion",
    proof: null,
  };
  expect(readDownloadMoveReview(value, id, external, false, null, now)).not.toBeNull();
  const held = {
    ...preview(),
    state: "held",
    mode: null,
    effect: null,
    proof: null,
    blockedReason: "source-in-use",
    reviewToken: null,
    revision: null,
    expiresAt: null,
  };
  expect(readDownloadMoveReview(held, id, external, true, target, now)?.state).toBe("held");
  expect(
    readDownloadMoveReview({ ...held, reviewToken: id }, id, external, true, target, now)
  ).toBeNull();
});
it("validates operation-bound receipts without accepting byte-completion or automatic replay claims", () => {
  expect(readDownloadMoveReceipt(receipt(), id, external, operationId)?.confirmedNativeState).toBe(
    false
  );
  for (const patch of [
    { operationId: id },
    { externalId: "other" },
    { bytesMoved: "complete" },
    { automaticRetry: true },
  ])
    expect(
      readDownloadMoveReceipt({ ...receipt(), ...patch }, id, external, operationId)
    ).toBeNull();
  expect(
    readDownloadMoveReceipt(receipt(), id, external, operationId, "after-completion")
  ).toBeNull();
});
it("does not resurrect cleared operations or settle a different pending command", () => {
  const old = { operationId, stage: "pending" as const, mode: "relocate-now" as const };
  expect(settleDownloadMoveFlow(null, operationId, old)).toBeNull();
  expect(settleDownloadMoveFlow(old, id, null)).toBe(old);
  expect(settleDownloadMoveFlow(old, operationId, null)).toBeNull();
});
it("makes acknowledgement and native readback distinct from physical byte completion", () => {
  const value = readDownloadMoveReceipt(receipt(), id, external, operationId)!;
  const html = renderToStaticMarkup(createElement(DownloadMoveReceiptFacts, { receipt: value }));
  expect(html).toContain("client acknowledged");
  expect(html).toContain("not confirmed by readback");
  expect(html).toContain("does not prove that bytes finished moving");
});
it("shows unresolved outcomes with an explicit no-retry boundary", () => {
  const value = readDownloadMoveReceipt(
    { ...receipt(), outcome: "outcome-unknown" },
    id,
    external,
    operationId
  )!;
  const html = renderToStaticMarkup(createElement(DownloadMoveReceiptFacts, { receipt: value }));
  expect(html).toContain("client outcome is unknown");
  expect(html).toContain("not automatically retried");
  expect(html).not.toContain("completed successfully");
});
