import { describe, expect, it } from "vitest";
import { readThroughput, throughputLine, throughputPollMs } from "./sidebar-throughput.js";

describe("SN028 sidebar throughput", () => {
  it("disappears when nothing runs or the answer is unusable", () => {
    expect(throughputLine(readThroughput({ active: 0, downloading: 0, bytesPerSecond: null }))).toBeNull();
    expect(throughputLine(readThroughput({ active: "3" }))).toBeNull();
    expect(readThroughput(null)).toBeNull();
  });
  it("names the speed only when a client reported one", () => {
    const withSpeed = throughputLine(readThroughput({ active: 3, downloading: 2, bytesPerSecond: 42_000_000 }));
    expect(withSpeed).toMatch(/42/);
    expect(withSpeed).toMatch(/3/);
    const noSpeed = throughputLine(readThroughput({ active: 2, downloading: 0, bytesPerSecond: null }));
    expect(noSpeed).not.toMatch(/\/s/);
  });
  it("polls fast while active", () => {
    expect(throughputPollMs({ active: 1, downloading: 1, bytesPerSecond: 1 })).toBe(15_000);
    expect(throughputPollMs(null)).toBe(60_000);
  });
});
