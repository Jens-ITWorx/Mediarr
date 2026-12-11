import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import type { HttpRequester } from "@mediarr/networking";
import { OpenSubtitlesAdapter } from "./opensubtitles.js";
import { SubtitleEngine } from "./engine.js";
import { SubtitleInventory } from "./inventory.js";
import { scoreCandidate, type SubtitleCandidate } from "./scoring.js";
import type { SubtitleRequirement } from "./languages.js";

const requirement: SubtitleRequirement = {
  language: "nl-be",
  forced: "no",
  hearingImpaired: "no",
  minScore: 60,
  cutoffScore: 90,
};
const profile = { equivalences: { "nl-be": ["nl", "nl-nl"] } };
const context = {
  releaseTitle: "Show.S01E02.WEB-GROUP",
  releaseGroup: "GROUP",
  season: 1,
  episode: 2,
};
const base: SubtitleCandidate = {
  provider: "fixture",
  providerPriority: 0,
  language: "nl-nl",
  forced: false,
  hearingImpaired: false,
  releaseName: context.releaseTitle,
  format: "srt",
  hashMatch: false,
  downloadRef: "nl-nl",
};
let ctx: TestDbContext | undefined;
let directory: string | undefined;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = undefined;
  if (directory) rmSync(directory, { recursive: true, force: true });
  directory = undefined;
});
async function engineFixture(candidates: SubtitleCandidate[]) {
  ctx = await createSqliteTestDb();
  const engine = new SubtitleEngine(ctx.handle.db, undefined, testWriteAuthorizer());
  engine.register({
    key: "fixture",
    search: async () => candidates,
    download: async () => Buffer.from("1\n00:00:01,000 --> 00:00:02,000\nOndertitel\n"),
  });
  return engine;
}

it("OpenSubtitles requires a reported language and never derives Flemish from its query", async () => {
  const http: HttpRequester = {
    request: async (url) => {
      const data = [undefined, 1, "../../nl-be", "nl", "NL-BE"].map((language, index) => ({
        attributes: { language, files: [{ file_id: index + 1 }] },
      }));
      const body = Buffer.from(JSON.stringify({ data }));
      return {
        statusCode: 200,
        headers: {},
        body,
        url: String(url),
        text: () => body.toString(),
        json: () => JSON.parse(body.toString()),
      };
    },
  };
  const adapter = new OpenSubtitlesAdapter(http, { apiKey: "fixture-key" });
  expect(
    (await adapter.search({ mediaTitle: "Film", languages: ["nl-be"] })).map((row) => [
      row.downloadRef,
      row.language,
    ])
  ).toEqual([
    ["4", "nl"],
    ["5", "nl-be"],
  ]);
});

it("prefers provider-reported nl-BE over Dutch fallbacks only at equal eligible matching score", async () => {
  const engine = await engineFixture([
    base,
    { ...base, language: "nl", downloadRef: "nl" },
    { ...base, language: "NL-BE", downloadRef: "be" },
  ]);
  const report = await engine.search(requirement, context, profile, {
    mediaTitle: "Show",
    season: 1,
    episode: 2,
  });
  expect(report.candidates.map((row) => row.candidate.downloadRef)).toEqual(["be", "nl-nl", "nl"]);
  expect(new Set(report.candidates.map((row) => row.score)).size).toBe(1);
  expect(report.candidates.every((row) => row.eligible)).toBe(true);
  expect(report.candidates[0]!.candidate.language).toBe("NL-BE");
});

it("does not weaken measured hash, episode identity, minimum score or forced/HI gates for Flemish preference", async () => {
  const engine = await engineFixture([
    { ...base, language: "nl-be", downloadRef: "be" },
    { ...base, hashMatch: true, downloadRef: "hash" },
    { ...base, language: "nl-be", forced: true, hashMatch: true, downloadRef: "wrong-forced" },
    { ...base, language: "nl-be", hearingImpaired: true, hashMatch: true, downloadRef: "wrong-hi" },
    {
      ...base,
      language: "nl-be",
      releaseName: "Show.S01E03.WEB-GROUP",
      hashMatch: true,
      downloadRef: "wrong-episode",
    },
    { ...base, language: "nl-be", releaseName: "Unrelated", downloadRef: "weak" },
  ]);
  const report = await engine.search(requirement, context, profile, {
    mediaTitle: "Show",
    season: 1,
    episode: 2,
    fileHash: "0123456789abcdef",
  });
  expect(
    report.candidates.filter((row) => row.eligible).map((row) => row.candidate.downloadRef)
  ).toEqual(["hash", "be"]);
  expect(report.candidates.filter((row) => !row.eligible)).toHaveLength(4);
  const withoutHash = await engine.search(requirement, context, profile, {
    mediaTitle: "Show",
    season: 1,
    episode: 2,
  });
  expect(withoutHash.candidates[0]!.candidate.downloadRef).toBe("be");
  expect(withoutHash.candidates.every((row) => !row.candidate.hashMatch)).toBe(true);
});

it("places fallback at its actual Dutch path and preserves both original variant sidecars", async () => {
  const candidate = { ...base, language: "nl", downloadRef: "nl" };
  const engine = await engineFixture([candidate]);
  directory = mkdtempSync(path.join(os.tmpdir(), "mediarr-subtitle-variants-"));
  const media = path.join(directory, "Show.S01E02.mkv");
  await fs.writeFile(media, "inert video fixture");
  const id = randomUUID();
  const now = nowIso();
  await ctx!.handle.db
    .insertInto("file_assets")
    .values({
      id,
      path: media,
      size_bytes: 19,
      mtime: null,
      media_info: null,
      discovered_at: now,
      verified_at: null,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: null,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  const bePath = media.replace(/\.mkv$/, ".nl-be.srt");
  const nlPath = media.replace(/\.mkv$/, ".nl.srt");
  await fs.writeFile(bePath, "original Flemish");
  await fs.writeFile(nlPath, "original Dutch");
  const inventory = new SubtitleInventory(ctx!.handle.db);
  await inventory.discoverExternal(id, media);
  const scored = scoreCandidate(candidate, requirement, context, profile.equivalences);
  await expect(engine.downloadAndPlace(scored, id, media, requirement)).rejects.toThrow(
    /original subtitle/
  );
  expect(await fs.readFile(bePath, "utf8")).toBe("original Flemish");
  expect(await fs.readFile(nlPath, "utf8")).toBe("original Dutch");
  const placed = await engine.downloadAndPlace(scored, id, media, requirement, {
    replaceOriginal: true,
  });
  expect(placed.path).toBe(nlPath);
  expect(await fs.readFile(bePath, "utf8")).toBe("original Flemish");
  expect(
    await ctx!.handle.db
      .selectFrom("subtitle_artifacts")
      .select(["language", "path"])
      .where("id", "=", placed.artifactId)
      .executeTakeFirst()
  ).toEqual({ language: "nl", path: nlPath });
  // A preference is not authority to replace at equal score or rewrite the fallback's language.
  await expect(
    engine.downloadAndPlace(scored, id, media, requirement, { replaceOriginal: true })
  ).rejects.toThrow(/not an upgrade/);
});
