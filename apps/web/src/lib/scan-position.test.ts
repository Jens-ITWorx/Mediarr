import { describe, expect, it } from "vitest";
import {
  START_POSITION,
  nextPosition,
  parseScanPosition,
  previousPosition,
  scanRange,
} from "./scan-position.js";

describe("OP115 recovery scan position", () => {
  it("counts the item range across pages", () => {
    expect(scanRange(START_POSITION, 100)).toEqual({ page: 1, from: 1, to: 100 });
    const second = nextPosition(START_POSITION, "c1", 100);
    const third = nextPosition(second, "c2", 87);
    expect(scanRange(third, 50)).toEqual({ page: 3, from: 188, to: 237 });
    expect(previousPosition(third)).toEqual(second);
    expect(previousPosition(START_POSITION)).toEqual(START_POSITION);
  });

  it("restores only a well-formed remembered position", () => {
    const saved = JSON.stringify(nextPosition(START_POSITION, "c1", 100));
    expect(parseScanPosition(saved)).toEqual({ cursors: [null, "c1"], counts: [100] });
    expect(parseScanPosition(null)).toEqual(START_POSITION);
    expect(parseScanPosition("{bad")).toEqual(START_POSITION);
    expect(parseScanPosition(JSON.stringify({ cursors: ["c1"], counts: [] }))).toEqual(START_POSITION);
    expect(parseScanPosition(JSON.stringify({ cursors: [null, "c1"], counts: [] }))).toEqual(START_POSITION);
    expect(parseScanPosition(JSON.stringify({ cursors: [null, 5], counts: [1] }))).toEqual(START_POSITION);
    expect(parseScanPosition(JSON.stringify({ cursors: [null, "c1"], counts: [-1] }))).toEqual(START_POSITION);
  });
});
