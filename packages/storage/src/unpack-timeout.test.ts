import type * as ChildProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fsp from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof ChildProcess>()),
  spawn: spawnMock,
}));
import { archiveExtractionTimeoutMs, SystemSevenZipTool } from "./unpack.js";
let children: (EventEmitter & {
  stdout: EventEmitter;
  stderr: EventEmitter;
  kill: ReturnType<typeof vi.fn>;
})[];
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(fsp, "readdir").mockResolvedValue([]);
  children = [];
  spawnMock.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(() => {
        queueMicrotask(() => child.emit("close", null));
        return true;
      }),
    });
    children.push(child);
    return child;
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});
describe("bounded archive tool deadlines", () => {
  it("scales extraction by declared bytes with a finite ceiling and explicit custom cap", () => {
    expect(archiveExtractionTimeoutMs(0)).toBe(30 * 60_000);
    expect(archiveExtractionTimeoutMs(10 * 1024 ** 3)).toBeGreaterThan(
      archiveExtractionTimeoutMs(1024 ** 3)
    );
    expect(archiveExtractionTimeoutMs(1024 ** 4)).toBe(6 * 60 * 60_000);
    expect(archiveExtractionTimeoutMs(Number.NaN)).toBe(30 * 60_000);
    expect(archiveExtractionTimeoutMs(10 * 1024 ** 3, 5000)).toBe(5000);
  });
  it("keeps inspection short while a large extraction can continue and its job signal still ends it", async () => {
    const tool = new SystemSevenZipTool("synthetic-7z");
    const inspection = tool.inspect("archive.7z");
    const rejected = expect(inspection).rejects.toThrow(/exceeded 30000ms/);
    await vi.advanceTimersByTimeAsync(30_001);
    await rejected;
    const controller = new AbortController();
    const extraction = tool.extract("archive.7z", "staging", controller.signal, 10 * 1024 ** 3);
    const aborted = expect(extraction).rejects.toThrow(/exited/);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(children[1]!.kill).not.toHaveBeenCalled();
    controller.abort();
    await aborted;
    expect(children[1]!.kill).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("does not launch an extractor for an already cancelled job", async () => {
    const controller = new AbortController();
    controller.abort(new Error("job cancelled"));
    await expect(
      new SystemSevenZipTool("synthetic").extract("archive.7z", "staging", controller.signal, 1024)
    ).rejects.toThrow("job cancelled");
    expect(spawnMock).not.toHaveBeenCalled();
  });
});
