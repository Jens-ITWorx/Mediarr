import { createHash } from "node:crypto";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { IID3V2 } from "jamp3";
import { readMp3Preservation, planMp3TagEdit, assertMp3TagsPreserved } from "./mp3-preservation.js";
import { mp3Fixture, mp3FixturePayload as payload } from "./mp3-preservation.fixture.js";
import { mp3TagCopyReview, mp3TagCopyReviewSchema, musicCopyVersionMatches } from "./mp3-tag-copy.js";

const tags = { title: "New title", album: "New album", discNumber: 2, trackNumber: 4 };
const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

describe("bounded MP3 tag preservation with the pinned ID3 engine", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "mediarr-mp3-"));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });
  const file = async (name: string, bytes: Buffer) => {
    const target = path.join(root, name);
    await writeFile(target, bytes, { flag: "wx" });
    return target;
  };
  for (const version of [3, 4])
    it(`retains all unrelated raw frames and exact payload for ID3v2.${version}`, async () => {
      const original = await file("original.mp3", await mp3Fixture(version));
      const source = await readMp3Preservation(original);
      expect(source.payload.sha256).toBe(hash(payload));
      const plan = await planMp3TagEdit(source, tags);
      const copy = await file("copy.mp3", Buffer.concat([plan.tagBytes, payload]));
      const derived = await readMp3Preservation(copy);
      expect(() => assertMp3TagsPreserved(source, derived, tags)).not.toThrow();
      expect(derived.tags).toEqual({ ...tags, discNumber: "2/2", trackNumber: "4/12" });
      expect(derived.identity.sizeBytes).toBe(source.identity.sizeBytes);
      expect(derived.payload.offset).toBe(source.payload.offset);
      expect(await readFile(original)).toEqual(await mp3Fixture(version));
      const changed = { ...derived, retainedFrames: derived.retainedFrames.slice(1) };
      expect(() => assertMp3TagsPreserved(source, changed, tags)).toThrow(/retained/i);
      expect(() =>
        assertMp3TagsPreserved(
          source,
          { ...derived, payload: { ...derived.payload, sha256: "0".repeat(64) } },
          tags
        )
      ).toThrow(/payload/i);
    });
  it("refuses FLAC-only profile extras instead of silently dropping them", async () => {
    const source = await readMp3Preservation(await file("extras.mp3", await mp3Fixture()));
    await expect(planMp3TagEdit(source, { ...tags, artist: "Canonical" })).rejects.toThrow(
      /explicit album artist only/
    );
  });
  it("grants TPE2 only in a strict v4 review and preserves legacy v3's raw album artist", async()=>{
    const original=await file("artist.mp3",await mp3Fixture()),source=await readMp3Preservation(original);
    const legacy=await mp3TagCopyReview(source,tags),expanded=await mp3TagCopyReview(source,{...tags,albumArtist:"Various Artists"});
    expect(legacy.version).toBe(3);expect(expanded.version).toBe(4);
    expect(mp3TagCopyReviewSchema.safeParse({...legacy,tags:{...legacy.tags,albumArtist:"Unreviewed"}}).success).toBe(false);
    expect(mp3TagCopyReviewSchema.safeParse({...expanded,tags}).success).toBe(false);
    expect(musicCopyVersionMatches(4,"tags")).toBe(false);
    for(const review of [legacy,expanded]) {
      const edit=await planMp3TagEdit(source,review.tags),derived=await readMp3Preservation(await file(`v${review.version}.mp3`,Buffer.concat([edit.tagBytes,payload])));
      expect(()=>assertMp3TagsPreserved(source,derived,review.tags)).not.toThrow();
      expect(derived.albumArtist.value).toBe(review.version===3?"Album artist":"Various Artists");
      expect(derived.retainedFrames.filter(frame=>frame.id!=="TPE2")).toEqual(source.retainedFrames.filter(frame=>frame.id!=="TPE2"));
      if(review.version===4) expect(()=>assertMp3TagsPreserved(source,derived,legacy.tags)).toThrow(/retained/);
    }
  });
  it("holds managed duplicate/custom album artist aliases while legacy reviews preserve their bytes",async()=>{
    for(const extra of [
      {id:"TPE2",value:{text:"Other"} as IID3V2.FrameValue.Text},
      {id:"TXXX",value:{id:"ALBUMARTIST",text:"Other"} as IID3V2.FrameValue.IdAscii},
    ]) {
      const source=await readMp3Preservation(await file(`${extra.id}.mp3`,await mp3Fixture(3,[extra])));
      await expect(planMp3TagEdit(source,{...tags,albumArtist:"Various Artists"})).rejects.toThrow(/ambiguous album artist/);
      const legacy=await planMp3TagEdit(source,tags),derived=await readMp3Preservation(await file(`${extra.id}-legacy.mp3`,Buffer.concat([legacy.tagBytes,payload])));
      expect(()=>assertMp3TagsPreserved(source,derived,tags)).not.toThrow();
    }
  });
  it("refuses duplicate number frames and totals below the reviewed number", async () => {
    const source = await readMp3Preservation(
      await file(
        "original.mp3",
        await mp3Fixture(3, [{ id: "TRCK", value: { text: "3/11" } as IID3V2.FrameValue.Text }])
      )
    );
    await expect(planMp3TagEdit(source, tags)).rejects.toThrow(/ambiguous/i);
    const clean = await readMp3Preservation(await file("clean.mp3", await mp3Fixture()));
    await expect(planMp3TagEdit(clean, { ...tags, trackNumber: 13 })).rejects.toThrow(/total/i);
  });
  it("refuses insufficient padding, unsafe reviewed strings and missing numeric scope", async () => {
    const source = await readMp3Preservation(
      await file("original.mp3", await mp3Fixture(3, [], 0))
    );
    await expect(planMp3TagEdit(source, { ...tags, title: "x".repeat(1000) })).rejects.toThrow(
      /padding/i
    );
    await expect(planMp3TagEdit(source, { ...tags, title: "bad\u0000title" })).rejects.toThrow();
    await expect(planMp3TagEdit(source, { ...tags, discNumber: 0 })).rejects.toThrow();
  });
  it("refuses contradictory separate ID3 track/disc totals without changing unrelated frames", async () => {
    for (const [id, text] of [
      ["TRACKTOTAL", "11"],
      ["DISCTOTAL", "1"],
    ]) {
      const source = await readMp3Preservation(
        await file(
          `${id}.mp3`,
          await mp3Fixture(3, [
            { id: "TXXX", value: { id: id!, text: text! } as IID3V2.FrameValue.IdAscii },
          ])
        )
      );
      await expect(planMp3TagEdit(source, tags)).rejects.toThrow(/total/i);
    }
  });
  it("refuses flagged tags, ID3v1 conflicts, unexplained padding and non-MPEG payload", async () => {
    for (const variant of ["flags", "v1", "padding", "payload"] as const) {
      let bytes = await mp3Fixture();
      if (variant === "flags") bytes[5] = 0x80;
      if (variant === "v1") bytes = Buffer.concat([bytes, Buffer.from("TAG"), Buffer.alloc(125)]);
      if (variant === "padding") bytes[bytes.length - payload.length - 1] = 1;
      if (variant === "payload") bytes[bytes.length - payload.length] = 0;
      await expect(readMp3Preservation(await file(`${variant}.mp3`, bytes))).rejects.toThrow();
    }
  });
  it("refuses noncanonical framing silently repaired by a tolerant reader", async () => {
    const bytes = await mp3Fixture();
    bytes[10] = 33;
    await expect(readMp3Preservation(await file("bad.mp3", bytes))).rejects.toThrow();
    await expect(
      readMp3Preservation(
        await file(
          "unknown.mp3",
          await mp3Fixture(3, [
            {
              id: "XABC",
              invalid: "opaque",
              value: { bin: Buffer.from([1, 2, 3]) } as IID3V2.FrameValue.Bin,
            },
          ])
        )
      )
    ).rejects.toThrow(/framing/i);
  });
});
