import { expect, it } from "vitest";
import { classifyUndoResponse } from "./operations-recovery.js";
const items = [
  { kind: "config-change" as const, id: "a" },
  { kind: "recycle-item" as const, id: "b" },
];
const response = () => ({
  succeeded: 1,
  failed: 1,
  results: [
    { ...items[0], ok: true, message: "Restored" },
    { ...items[1], ok: false, message: "Conflict" },
  ],
});
it("retains each undo result and reselects only explicit failures", () => {
  expect(classifyUndoResponse(response(), items)).toMatchObject({
    known: true,
    succeeded: 1,
    failed: 1,
    retryKeys: ["recycle-item:b"],
  });
});
it.each([
  null,
  {},
  { succeeded: 2, failed: 0, results: [] },
  { ...response(), succeeded: 2 },
  { ...response(), results: [response().results[0]] },
  { ...response(), results: [response().results[0], response().results[0]] },
  {
    ...response(),
    results: [response().results[0], { ...items[1], ok: "false", message: "Conflict" }],
  },
  {
    ...response(),
    results: [
      response().results[0],
      { kind: "recycle-item", id: "other", ok: false, message: "Conflict" },
    ],
  },
])(
  "does not claim a complete recovery or authorize retries from incomplete evidence: %j",
  (value) => {
    expect(classifyUndoResponse(value, items)).toEqual({ known: false });
  }
);
