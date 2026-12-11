import { expect, it } from "vitest";
import { readWorkbenchScan, rememberWorkbenchScan, rememberedWorkbenchScan, workbenchScanPoll } from "./workbench-scan.js";
const id = "11111111-1111-4111-8111-111111111111";
export const snapshot = { jobId: id, status: "running", progressCurrent: 1, progressTotal: 3, phase: "analyzing", scanned: 1, remaining: 2, incomplete: true, stoppedReason: "interrupted", candidates: [] };
it("bounds status/results and stops polling on errors or non-active states", () => {
  expect(readWorkbenchScan(snapshot, id)?.scanned).toBe(1);
  expect(readWorkbenchScan(snapshot, id, true)).toBeNull();
  expect(readWorkbenchScan({ ...snapshot, remaining: 999999 }, id)).toBeNull();
  expect(readWorkbenchScan(snapshot, "other-job")).toBeNull();
  expect(workbenchScanPoll({ state: { status: "success", data: { status: "running" } } })).toBe(2000);
  for (const status of ["failed", "succeeded", "cancelled", "unknown"]) expect(workbenchScanPoll({ state: { status: "success", data: { status } } })).toBe(false);
  expect(workbenchScanPoll({ state: { status: "error", data: { status: "running" } } })).toBe(false);
});
it("persists only an opaque scan ID inside the actor/adult scope and reports storage refusal", () => {
  const data = new Map<string, string>(), storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); }, removeItem: (key: string) => { data.delete(key); } };
  expect(rememberWorkbenchScan(["actor", true], id, storage)).toBe(true);
  expect([...data.values()]).toEqual([id]);
  expect(rememberedWorkbenchScan(["actor", true], storage)).toBe(id);
  expect(rememberedWorkbenchScan(["actor", false], storage)).toBeNull();
  expect(rememberedWorkbenchScan(["other-actor", true], storage)).toBeNull();
  expect(rememberWorkbenchScan(["actor", true], null, storage)).toBe(true);
  expect(rememberedWorkbenchScan(["actor", true], storage)).toBeNull();
  expect(rememberWorkbenchScan(["actor", true], id, { ...storage, setItem: () => { throw new Error("blocked"); } })).toBe(false);
});
