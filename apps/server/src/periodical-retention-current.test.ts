import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { FileAssetRepository } from "@mediarr/domain";
import { OwnershipGraph, statIdentity } from "@mediarr/storage";
import { PeriodicalRepository } from "@mediarr/periodicals";
import { createRuntime } from "./services/runtime.js";
import { assertCurrentPeriodicalRecycle } from "./services/periodicalRetentionCurrent.js";

it("keeps a selected old issue when the owner changes retention before the fenced recycle or the newest window changes", async () => {
  const ctx = await createSqliteTestDb(),
    db = ctx.handle.db;
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-periodical-policy-race-"));
  const library = path.join(dir, "media", "periodicals");
  await mkdir(library, { recursive: true });
  const runtime = createRuntime(db, { dataDir: dir });
  try {
    await runtime.mode.set("normal");
    await runtime.mode.setObserve(false);
    const repo = new PeriodicalRepository(db);
    const publicationId = await repo.createPublication({
      feedUrl: "https://example.invalid/feed",
      meta: { title: "Fixture", publisher: null, description: null, language: null },
      monitored: true,
      retentionKeepLatest: 1,
      rootFolder: library,
    });
    const files = [];
    for (const number of [1, 2]) {
      const id = await repo.upsertIssue(publicationId, {
        guid: `issue-${number}`,
        title: `Issue ${number}`,
        publishedAt: `2026-01-0${number}T00:00:00.000Z`,
        enclosureUrl: "https://example.invalid/issue.pdf",
        enclosureType: "application/pdf",
        enclosureLength: null,
        format: "pdf",
      });
      const file = path.join(library, `${number}.pdf`);
      await writeFile(file, `fixture issue ${number}`);
      const identity = await statIdentity(file);
      const asset = await new FileAssetRepository(db).upsertByPath({ path: file, ...identity });
      await new OwnershipGraph(db).ingestLibraryFile(asset.id, file, identity);
      await repo.linkIssueFile(id, asset.id, "pdf");
      files.push({ identityId: id, fileAssetId: asset.id, path: file });
    }
    const old = files[0]!,
      policy = (await repo.getPublication(publicationId))!;
    await expect(assertCurrentPeriodicalRecycle(db, policy, old)).resolves.toBeUndefined();
    await db
      .updateTable("periodical_publications")
      .set({ retention_action: "archive", retention_revision: randomUUID() })
      .where("identity_id", "=", publicationId)
      .execute();
    let fences = 0;
    const removed = await runtime.commands.recycleAttachmentFile(
      "periodical-issue",
      old.identityId,
      {
        title: "Fixture old issue",
        stopMonitoring: true,
        retention: true,
        expectedFileIds: [old.fileAssetId],
        expectedFilePaths: [old.path],
        assertActive: async (connection) => {
          fences++;
          await assertCurrentPeriodicalRecycle(connection, policy, old);
        },
      },
      randomUUID()
    );
    expect(fences).toBeGreaterThan(0);
    expect(removed.status).toBe("reconciliation_required");
    expect(await readFile(old.path, "utf8")).toBe("fixture issue 1");
    expect((await repo.getIssue(old.identityId))?.fileAssetId).toBe(old.fileAssetId);
    await db
      .updateTable("periodical_publications")
      .set({ retention_action: "recycle", retention_revision: policy.retentionRevision })
      .where("identity_id", "=", publicationId)
      .execute();
    await db
      .updateTable("periodical_issues")
      .set({ published_at: "2027-01-01T00:00:00.000Z" })
      .where("identity_id", "=", old.identityId)
      .execute();
    await expect(assertCurrentPeriodicalRecycle(db, policy, old)).rejects.toMatchObject({
      statusCode: 409,
    });
  } finally {
    await runtime.stop();
    await ctx.cleanup();
    if (path.dirname(dir) !== path.resolve(tmpdir())) throw new Error("Unexpected disposable path");
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
