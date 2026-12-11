import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { createRuntime } from "./services/runtime.js";

it("registers configured domain roots as read-only discovery roots including creators", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-media-roots-"));
  const ctx = await createSqliteTestDb();
  const domains = [
    "movie",
    "series",
    "music",
    "book",
    "audiobook",
    "comic",
    "podcast",
    "creator",
    "rom",
  ] as const;
  const mediaRoots = Object.fromEntries(
    domains.map((domain) => [domain, path.join(dir, "mounted", domain)])
  );
  const runtime = createRuntime(ctx.handle.db, {
    dataDir: dir,
    appConfig: { allowPrivateHosts: [], mediaRoots, mediaRootsReadOnly: true },
  });
  try {
    const roots = runtime.workbench.roots();
    for (const domain of domains)
      expect(roots.find((root) => root.id === `library:${domain}`)).toMatchObject({
        path: mediaRoots[domain],
        writable: false,
        domain,
      });
    expect(runtime.libraryRoots).toEqual({ movie: mediaRoots.movie, series: mediaRoots.series });
  } finally {
    await runtime.stop();
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});
