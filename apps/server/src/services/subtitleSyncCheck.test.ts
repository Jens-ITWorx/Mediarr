import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository } from "@mediarr/domain";
import { checkSubtitleSync, estimateOffset } from "./subtitleSyncCheck.js";

/** FE111 — subtitle timing checked against the transcribed subtitle of the same file. */
const LINES = [
  "Where were you last night",
  "I was waiting at the station",
  "The train never came though",
  "Then we should call the police",
  "Nobody believes that story anymore",
  "Bring the coffee and the blankets",
  "Tomorrow morning everything changes",
];

const srt = (shiftMs: number, lines = LINES) =>
  lines
    .map((text, index) => {
      const start = 10_000 + index * 5_000 + shiftMs;
      const stamp = (ms: number) => {
        const h = Math.floor(ms / 3_600_000);
        const m = Math.floor((ms % 3_600_000) / 60_000);
        const s = Math.floor((ms % 60_000) / 1000);
        return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`;
      };
      return `${index + 1}\n${stamp(start)} --> ${stamp(start + 2_000)}\n${text}\n`;
    })
    .join("\n");

describe("estimateOffset", () => {
  const cues = (text: string) =>
    text.split("\n\n").map((block) => {
      const [, timing, line] = block.split("\n");
      const [h, m, rest] = timing!.split(" --> ")[0]!.split(":");
      const [s, ms] = rest!.split(",");
      return { startSeconds: Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000, text: line! };
    });
  it("finds a fixed two-second lag", () => {
    expect(estimateOffset(cues(srt(2_000)), cues(srt(0)))).toMatchObject({ verdict: "offset", offsetMs: -2000, pairs: 7, agreement: 1 });
  });
  it("calls matching timing in sync and too few pairs unclear", () => {
    expect(estimateOffset(cues(srt(100)), cues(srt(0))).verdict).toBe("in-sync");
    expect(estimateOffset(cues(srt(0, LINES.slice(0, 3))), cues(srt(0))).verdict).toBe("unclear");
  });
});

describe("checkSubtitleSync", () => {
  let ctx: TestDbContext;
  let dir: string;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    dir = await mkdtemp(path.join(tmpdir(), "mediarr-synccheck-"));
  });
  afterEach(async () => {
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  it("compares with the transcribed subtitle of the same language and reports when none exists", async () => {
    const db = ctx.handle.db;
    const media = await new FileAssetRepository(db).upsertByPath({ path: path.join(dir, "movie.mkv"), sizeBytes: 10 });
    const external = path.join(dir, "movie.en.srt");
    const whisper = path.join(dir, "movie.en.whisper.srt");
    await writeFile(external, srt(2_000));
    await writeFile(whisper, srt(0));
    const artifact = (origin: "downloaded" | "transcribed", file: string) => {
      const id = randomUUID();
      return db
        .insertInto("subtitle_artifacts")
        .values({ id, media_file_asset_id: media.id, language: "en", forced: 0, hearing_impaired: 0, kind: "external", origin, parent_artifact_id: null, path: file, stream_index: null, provider: null, score: null, format: "srt", superseded_at: null, created_at: "2026-11-01T00:00:00.000Z" })
        .execute()
        .then(() => id);
    };
    const subtitleId = await artifact("downloaded", external);
    expect(await checkSubtitleSync(db, subtitleId)).toEqual({ state: "no-transcript", language: "en" });
    await artifact("transcribed", whisper);
    expect(await checkSubtitleSync(db, subtitleId)).toMatchObject({ state: "checked", verdict: "offset", offsetMs: -2000 });
    expect(await checkSubtitleSync(db, randomUUID())).toEqual({ state: "not-external" });
  });
});
