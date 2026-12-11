import { expect, it } from "vitest";
import { documentAnalysisIsStale } from "./document-analysis.js";
const file = {
  id: "file",
  path: "/books/file.epub",
  device_id: "1",
  inode: "2",
  size_bytes: 20,
  mtime: "2026-11-16T00:00:00.000Z",
};
const receipt = {
  documentFacts: {
    version: 1,
    binding: {
      id: file.id,
      editionId: "edition",
      format: "epub",
      path: file.path,
      deviceId: "1",
      inode: "2",
      sizeBytes: 20,
      mtime: file.mtime,
    },
    source: { dev: "1", ino: "2", size: "20", mtimeNs: "1", ctimeNs: "1" },
    facts: { status: "verified", format: "epub" },
  },
};
it("invalidates only recognized document receipts whose current physical binding changed", () => {
  const raw = JSON.stringify(receipt);
  expect(documentAnalysisIsStale(raw, file)).toBe(false);
  for (const changed of [
    { path: "/books/renamed.epub" },
    { device_id: "3" },
    { inode: "3" },
    { size_bytes: 21 },
    { mtime: "2026-11-17T00:00:00.000Z" },
  ])
    expect(documentAnalysisIsStale(raw, { ...file, ...changed })).toBe(true);
});
it("never resets ordinary, malformed, unsupported-version or partial legacy metadata", () => {
  for (const raw of [
    null,
    "{}",
    "bad-json",
    '{"documentFacts":{"version":1}}',
    JSON.stringify({ documentFacts: { ...receipt.documentFacts, version: 2 } }),
    "x".repeat(1024 * 1024 + 1),
  ])
    expect(documentAnalysisIsStale(raw, { ...file, inode: "new" })).toBe(false);
});
