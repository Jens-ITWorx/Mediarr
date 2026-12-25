import { expect, it, vi } from "vitest";
import { runObserveIntentBatch } from "./observe-intents.js";

const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];

it("keeps all selections and issues no request when confirmation is cancelled", async () => {
  const confirm = vi.fn(async () => false), execute = vi.fn(async () => "succeeded");
  const result = await runObserveIntentBatch(rows, confirm, execute);
  expect(result).toBeNull();
  expect(execute).not.toHaveBeenCalled();
});

it("stops at the first uncertain result and leaves untouched rows identifiable", async () => {
  const execute = vi.fn(async (row: typeof rows[number]) => row.id === "a" ? "succeeded" : "unknown");
  const result = await runObserveIntentBatch(rows, async () => true, execute);
  expect(result?.map(({ row, outcome }) => [row.id, outcome])).toEqual([["a", "acknowledged"], ["b", "unknown"], ["c", "not-started"]]);
  expect(execute).toHaveBeenCalledTimes(2);
});

it("does not automatically retry transport errors", async () => {
  const execute = vi.fn(async () => { throw new Error("Connection lost"); });
  const result = await runObserveIntentBatch(rows, async () => true, execute);
  expect(result?.map(({ outcome }) => outcome)).toEqual(["unknown", "not-started", "not-started"]);
  expect(execute).toHaveBeenCalledTimes(1);
});

it("only labels a definite server refusal as refused", async () => {
  const execute = vi.fn(async () => "refused");
  const result = await runObserveIntentBatch(rows, async () => true, execute);
  expect(result?.map(({ outcome }) => outcome)).toEqual(["refused", "not-started", "not-started"]);
  expect(execute).toHaveBeenCalledTimes(1);
});
