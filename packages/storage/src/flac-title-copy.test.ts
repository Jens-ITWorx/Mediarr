import { copyFile, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { readFlacPreservation } from "./flac-preservation.js";
import {
  editOwnedFlacTitle,
  flacTitleCopyReview,
  flacTitleCopyReviewSchema,
  verifyFlacTitleCopy,
} from "./flac-title-copy.js";
import type { DerivationReceipt, StagedDerivationJournal } from "./staged-derivations.js";
import type { Db } from "@mediarr/database";

function structuralFixture(title: string) {
  // Framing fixture only; native decoder acceptance uses real encoded FLAC independently.
  const info = Buffer.alloc(34);
  info.writeBigUInt64BE((96000n << 44n) | (1n << 41n) | (23n << 36n) | 96000n, 10);
  const integer = (value: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32LE(value);
    return bytes;
  };
  const vendor = Buffer.from("fixture vendor"),
    entries = [`ARTIST=One`, `ARTIST=Two`, `TITLE=${title}`];
  const comments = Buffer.concat([
    integer(vendor.length),
    vendor,
    integer(entries.length),
    ...entries.flatMap((entry) => {
      const bytes = Buffer.from(entry);
      return [integer(bytes.length), bytes];
    }),
  ]);
  const block = (type: number, bytes: Buffer) => {
    const header = Buffer.alloc(4);
    header[0] = type;
    header.writeUIntBE(bytes.length, 1, 3);
    return Buffer.concat([header, bytes]);
  };
  return Buffer.concat([
    Buffer.from("fLaC"),
    block(0, info),
    block(4, comments),
    block(129, Buffer.alloc(4096 - comments.length)),
    Buffer.from("synthetic encoded-payload stand-in"),
  ]);
}

describe("exclusively owned FLAC title-copy postconditions", () => {
  async function fixture() {
    const dir = await mkdtemp(path.join(tmpdir(), "mediarr-flac-copy-proof-"));
    const original = path.join(dir, "original.flac"),
      copy = path.join(dir, "copy.flac");
    await writeFile(original, structuralFixture("Old title"));
    await copyFile(original, copy);
    const source = await readFlacPreservation(original),
      copied = await readFlacPreservation(copy);
    await writeFile(copy, structuralFixture("Reviewed title"));
    const derived = await readFlacPreservation(copy);
    const receipt = {
      ...copied.identity,
      type: "file" as const,
      linkCount: 1 as const,
      sha256: copied.sha256,
    };
    return {
      dir,
      original,
      copy,
      source,
      derived,
      receipt,
      cleanup: () => rm(dir, { recursive: true, force: true }),
    };
  }

  it("binds a bounded review and accepts only an unchanged-payload, distinct in-place copy", async () => {
    const f = await fixture();
    try {
      expect(flacTitleCopyReview(f.source, "Reviewed title").source.sha256).toBe(f.source.sha256);
      expect(() =>
        verifyFlacTitleCopy(f.source, f.derived, "Reviewed title", f.receipt)
      ).not.toThrow();
      expect(await readFlacPreservation(f.original)).toEqual(f.source);
      expect(f.derived.sha256).not.toBe(f.source.sha256);
    } finally {
      await f.cleanup();
    }
  });

  it("exports the same strict review parser without rereading source media", async () => {
    const f = await fixture();
    try {
      const review = flacTitleCopyReview(f.source, "Reviewed title");
      await rm(f.original);
      expect(flacTitleCopyReviewSchema.parse(JSON.parse(JSON.stringify(review)))).toEqual(review);
      expect(flacTitleCopyReviewSchema.safeParse({ ...review, bindings: {} }).success).toBe(false);
      expect(
        flacTitleCopyReviewSchema.safeParse({
          ...review,
          source: { ...review.source, identity: { ...review.source.identity, linkCount: 2 } },
        }).success
      ).toBe(false);
    } finally {
      await f.cleanup();
    }
  });

  it("refuses aliasing, hardlinks, reallocation and stale copy ownership even with retained audio", async () => {
    const f = await fixture();
    try {
      for (const derived of [
        { ...f.derived, identity: f.source.identity },
        { ...f.derived, identity: { ...f.derived.identity, linkCount: 2 } },
        {
          ...f.derived,
          identity: { ...f.derived.identity, sizeBytes: f.derived.identity.sizeBytes + 1 },
        },
        { ...f.derived, audio: { ...f.derived.audio, offset: f.derived.audio.offset + 1 } },
      ])
        expect(() => verifyFlacTitleCopy(f.source, derived, "Reviewed title", f.receipt)).toThrow();
      expect(() =>
        verifyFlacTitleCopy(f.source, f.derived, "Reviewed title", {
          ...f.receipt,
          sha256: "b".repeat(64),
        })
      ).toThrow();
      expect(() =>
        flacTitleCopyReview(
          { ...f.source, identity: { ...f.source.identity, linkCount: 2 } },
          "Reviewed title"
        )
      ).toThrow();
    } finally {
      await f.cleanup();
    }
  });

  it.each([undefined, 2])(
    "does not fabricate exclusive ownership from copy receipt linkCount %s",
    async (linkCount) => {
      const f = await fixture();
      try {
        const receipt = { ...f.receipt, linkCount } as unknown as DerivationReceipt;
        expect(() => verifyFlacTitleCopy(f.source, f.derived, "Reviewed title", receipt)).toThrow();
      } finally {
        await f.cleanup();
      }
    }
  );

  it.runIf(process.platform !== "linux")(
    "holds native mutation before ledger, subprocess or filesystem authority on unsupported platforms",
    async () => {
      const f = await fixture();
      const stage = await open(f.copy, "r+");
      const runner = vi.fn(),
        authorizeWrite = vi.fn(),
        read = vi.fn();
      try {
        await expect(
          editOwnedFlacTitle({
            db: {} as Db,
            journal: { read } as unknown as StagedDerivationJournal,
            id: "synthetic",
            revision: 0,
            owner: { jobId: "job", owner: "worker", token: "token", generation: 1 },
            stage,
            runner,
            authorizeWrite,
          })
        ).rejects.toThrow(/requires Linux/);
        expect(read).not.toHaveBeenCalled();
        expect(runner).not.toHaveBeenCalled();
        expect(authorizeWrite).not.toHaveBeenCalled();
        expect(await readFlacPreservation(f.copy)).toEqual(f.derived);
      } finally {
        await stage.close();
        await f.cleanup();
      }
    }
  );

  it("pre-cancellation performs no ledger read or tool invocation", async () => {
    const f = await fixture(),
      signal = AbortSignal.abort(new Error("cancelled before native correction"));
    const stage = await open(f.copy, "r+");
    const read = vi.fn(),
      runner = vi.fn(),
      authorizeWrite = vi.fn();
    try {
      await expect(
        editOwnedFlacTitle({
          db: {} as Db,
          journal: { read } as unknown as StagedDerivationJournal,
          id: "synthetic",
          revision: 0,
          owner: { jobId: "job", owner: "worker", token: "token", generation: 1 },
          stage,
          runner,
          authorizeWrite,
          signal,
        })
      ).rejects.toThrow("cancelled before native correction");
      expect(read).not.toHaveBeenCalled();
      expect(runner).not.toHaveBeenCalled();
      expect(authorizeWrite).not.toHaveBeenCalled();
    } finally {
      await stage.close();
      await f.cleanup();
    }
  });
});
