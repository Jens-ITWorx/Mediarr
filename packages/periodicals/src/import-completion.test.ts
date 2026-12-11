import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import type { HttpRequester } from "@mediarr/networking";
import { testDomainImportAuthority, testWriteAuthorizer } from "@mediarr/storage/testing";
import { PeriodicalRepository } from "./repository.js";
import { PeriodicalIssueImport } from "./import.js";

for (const dialect of await testDialects()) describe(`periodical original import completion [${dialect.name}]`, () => {
  it("recovers the original target without a second download or GUID-suffix placement", async () => {
    const context = await dialect.create(), db = context.handle.db;
    await db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
    const dir = await mkdtemp(path.join(tmpdir(), "mediarr-periodical-completion-"));
    const repo = new PeriodicalRepository(db);
    try {
      const publication = await repo.createPublication({ feedUrl: "https://generated.example/feed", monitored: true,
        formats: ["pdf"], meta: { title: "Generated Weekly", publisher: null, language: null, description: null } });
      const issueId = await repo.upsertIssue(publication, { guid: "original-guid", title: "Original Issue", publishedAt: "2026-11-01T12:00:00Z",
        enclosureUrl: "https://generated.example/issue.pdf", enclosureType: "application/pdf", enclosureLength: null, format: "pdf" });
      const download = vi.fn<NonNullable<HttpRequester["downloadToFile"]>>(async (url, target) => {
        const body = Buffer.from("%PDF-1.7\ngenerated fixture\n%%EOF");
        await writeFile(target, body);
        return { statusCode: 200, headers: {}, url: String(url), bytesWritten: body.length };
      });
      const http: HttpRequester = { request: async () => { throw new Error("unused buffered request"); }, downloadToFile: download };
      const importer = new PeriodicalIssueImport(db, http, { importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
        libraryRoot: path.join(dir, "library"), stagingRoot: path.join(dir, "stage"), completionAuthority: testDomainImportAuthority(),
        authorizeWrite: testWriteAuthorizer() });
      const original = PeriodicalRepository.prototype.linkIssueFile;
      const fail = vi.spyOn(PeriodicalRepository.prototype, "linkIssueFile").mockImplementationOnce(async function (this: PeriodicalRepository, id, file, format) {
        await original.call(this, id, file, format); throw new Error("crash after issue link");
      });
      try {
        const first = await importer.downloadAndImport(issueId);
        expect(first.status).toBe("failed");
        const intent = await db.selectFrom("domain_import_completions").select("plan_id").executeTakeFirstOrThrow();
        expect(first.reason).toContain(intent.plan_id);
        expect((await repo.getIssue(issueId))!.fileAssetId).toBeNull();
        const resumed = await importer.downloadAndImport(issueId);
        expect(resumed.status).toBe("imported");
        expect(download).toHaveBeenCalledTimes(1);
        expect(await db.selectFrom("import_plans").select("id").execute()).toEqual([{ id: intent.plan_id }]);
        expect(await db.selectFrom("file_assets").select("path").execute()).toEqual([{ path: resumed.file }]);
      } finally { fail.mockRestore(); }
    } finally { await context.cleanup(); await rm(dir, { recursive: true, force: true }); }
  });
});
