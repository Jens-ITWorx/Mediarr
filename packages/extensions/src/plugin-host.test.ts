import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  admitPluginSteps,
  discoverPluginFiles,
  planExternalPostImport,
  runPluginIsolated,
} from "./plugin-host.js";
import type { PostImportContext } from "./post-processor.js";

/** Master TODO 212/213 — a failing, hostile or runaway plugin never takes the core down. */
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__", "plugins");
const fixture = (name: string) => path.join(fixtures, `${name}.mjs`);
const work = mkdtempSync(path.join(tmpdir(), "mediarr-plugin-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

const context: PostImportContext = {
  importedFiles: [path.join(work, "film.mkv")],
  handoff: { tdarr: [], mediaServer: [path.join(work, "film.mkv")] },
  integrations: [{ id: "jf", kind: "jellyfin" }],
  partialMigration: false,
};
const fast = { timeoutMs: 3_000, maxOldGenerationSizeMb: 32 };

describe("isolated plugin host", () => {
  it("runs a well-behaved plugin in its own process", async () => {
    const result = await runPluginIsolated(fixture("good"), "plan", context, fast);
    expect(result).toMatchObject({
      ok: true,
      value: [{ kind: "job", type: "media.analyze", payload: { paths: context.importedFiles } }],
    });
  });

  it("contains a throwing, hanging, memory-hungry or exiting plugin", async () => {
    expect(await runPluginIsolated(fixture("throws"), "plan", context, fast)).toMatchObject({
      ok: false,
      kind: "error",
      message: "plugin bug",
    });
    const hang = await runPluginIsolated(fixture("hangs"), "plan", context, {
      ...fast,
      timeoutMs: 500,
    });
    expect(hang).toMatchObject({ ok: false, kind: "timeout" });
    expect(hang.durationMs).toBeLessThan(3_000);
    expect(await runPluginIsolated(fixture("memory"), "plan", context, fast)).toMatchObject({
      ok: false,
      kind: "crash",
    });
    expect(await runPluginIsolated(fixture("exits"), "plan", context, fast)).toMatchObject({
      ok: false,
      kind: "crash",
    });
    // the host process is untouched and keeps serving
    expect((await runPluginIsolated(fixture("good"), "plan", context, fast)).ok).toBe(true);
  }, 30_000);

  it("denies filesystem writes, child processes and inherited secrets", async () => {
    process.env.MEDIARR_PLUGIN_TEST_SECRET = "s3cret";
    const write = await runPluginIsolated(fixture("writes"), "plan", context, fast);
    expect(write).toMatchObject({ ok: false, kind: "error" });
    expect(existsSync(`${context.importedFiles[0]}.owned`)).toBe(false);
    expect(await runPluginIsolated(fixture("spawns"), "plan", context, fast)).toMatchObject({
      ok: false,
      kind: "error",
    });
    expect(await runPluginIsolated(fixture("env"), "plan", context, fast)).toMatchObject({
      ok: true,
      value: [],
    });
    delete process.env.MEDIARR_PLUGIN_TEST_SECRET;
  }, 30_000);

  it("executes only plans the built-ins could make, for this import", async () => {
    expect(
      admitPluginSteps(context, [
        {
          kind: "outbox",
          topic: "mediaserver.refresh",
          payload: { integrationId: "jf", paths: context.handoff.mediaServer },
        },
      ])
    ).toHaveLength(1);
    expect(() =>
      admitPluginSteps(context, [
        {
          kind: "outbox",
          topic: "tdarr.scan",
          payload: { integrationId: "jf", paths: context.importedFiles },
        },
      ])
    ).toThrow(/cannot take tdarr.scan/);
    const plan = await planExternalPostImport(
      context,
      [fixture("good"), fixture("overreach"), fixture("foreign-files"), fixture("throws")],
      fast
    );
    expect(plan.steps.map((step) => step.processor)).toEqual(["plugin:good"]);
    expect(plan.failed.map((failure) => failure.processor)).toEqual([
      "plugin:overreach",
      "plugin:foreign-files",
      "plugin:throws",
    ]);
    expect(plan.failed[1]!.error).toMatch(/outside this import/);
  }, 30_000);

  it("bounds plugin output and ignores noise around the result", async () => {
    expect(await runPluginIsolated(fixture("stderr-flood"), "plan", context, fast)).toMatchObject({
      ok: false,
      kind: "error",
      message: expect.stringMatching(/more output/),
    });
    expect(await runPluginIsolated(fixture("flood"), "plan", context, fast)).toMatchObject({
      ok: false,
      kind: "error",
      message: expect.stringMatching(/more output/),
    });
    expect(await runPluginIsolated(fixture("noisy"), "plan", context, fast)).toMatchObject({
      ok: true,
      value: [],
    });
  }, 30_000);

  it("refuses a fatal heap diagnostic before waiting for process close", async () => {
    expect(await runPluginIsolated(fixture("fatal-memory"), "plan", context, fast)).toMatchObject({
      ok: false,
      kind: "crash",
      message: "plugin process exhausted its JavaScript heap",
    });
  });

  it("bounds repeated fatal prefixes without blocking the parent on diagnostic matching", async () => {
    expect(
      await runPluginIsolated(fixture("stderr-prefix-flood"), "plan", context, fast)
    ).toMatchObject({
      ok: false,
      kind: "error",
      message: expect.stringMatching(/more output/),
    });
  });

  it("refuses analysis during a partial migration and duplicate steps", () => {
    const step = { kind: "job", type: "media.analyze", payload: { paths: context.importedFiles } };
    expect(() => admitPluginSteps({ ...context, partialMigration: true }, [step])).toThrow(
      /partial migration/
    );
    expect(admitPluginSteps(context, [step, step, step])).toHaveLength(1);
  });

  it("loads plugins only from the configured directory", async () => {
    expect(await discoverPluginFiles(undefined)).toEqual([]);
    expect((await discoverPluginFiles(fixtures)).map((file) => path.basename(file))).toContain(
      "good.mjs"
    );
  });
});
