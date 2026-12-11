import { linkSync, mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { statIdentity } from "@mediarr/storage";
import { discoverUnregisteredMedia, unregisteredMediaAnalysisDomain } from "./unregistered.js";

let tmp: string | null = null;

function root() {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-unregistered-media-"));
  return tmp;
}

afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = null;
});

describe("discoverUnregisteredMedia", () => {
  it("offers only a current regular video inside a registered movie root", async () => {
    const movieRoot = root();
    const filePath = path.join(movieRoot, "Arrival (2016)", "Arrival.2016.mkv");
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, "movie bytes");

    const [candidate] = await discoverUnregisteredMedia({
      paths: [filePath],
      roots: [
        { id: "library:movie", kind: "library", domain: "movie", path: movieRoot, writable: false },
      ],
      isRegistered: () => false,
    });

    expect(candidate).toMatchObject({
      status: "available",
      rootId: "library:movie",
      domain: "movie",
      relativePath: "Arrival (2016)/Arrival.2016.mkv",
      path: filePath,
      sizeBytes: 11,
    });
    expect(candidate!.id).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("extends safe discovery only across roots with a matching current Workbench capability", async () => {
    const base = root();
    const fixtures = [
      { domain: "comic", fileName: "Saga #1.cbz" },
      { domain: "book", fileName: "Author - Title.epub" },
      { domain: "audiobook", fileName: "Narrated Story.m4b" },
      { domain: "music", fileName: "01 - Track.flac" },
      { domain: "podcast", fileName: "2026-09-14 - Recovery Notes.mp3" },
      { domain: "creator", fileName: "2026-09-14 - Recovery Notes [dQw4w9WgXcQ].mp4" },
      { domain: "rom", fileName: "Metroid Prime.iso" },
      { domain: "adult", fileName: "Studio - Scene.mkv" },
    ] as const;
    const roots = fixtures.map((fixture) => ({
      id: `library:${fixture.domain}`,
      kind: "library" as const,
      domain: fixture.domain,
      path: path.join(base, fixture.domain),
      writable: false,
    }));
    const paths = fixtures.map((fixture) => {
      const filePath = path.join(base, fixture.domain, fixture.fileName);
      mkdirSync(path.dirname(filePath), { recursive: true });
      writeFileSync(filePath, `${fixture.domain} bytes`);
      return filePath;
    });
    const musicM4b = path.join(base, "music", "This is not a music-track candidate.m4b");
    writeFileSync(musicM4b, "audiobook bytes");

    const candidates = await discoverUnregisteredMedia({
      paths: [...paths, musicM4b],
      roots,
      isRegistered: () => false,
    });

    for (const fixture of fixtures) {
      expect(candidates).toContainEqual(
        expect.objectContaining({ domain: fixture.domain, status: "available" })
      );
    }
    expect(candidates).toContainEqual(
      expect.objectContaining({
        status: "stale",
        path: null,
        reason: expect.stringMatching(/extension supported by this library root/i),
      })
    );
    expect(unregisteredMediaAnalysisDomain("series")).toBe("episode");
    expect(unregisteredMediaAnalysisDomain("comic")).toBe("comic");
    expect(unregisteredMediaAnalysisDomain("book")).toBe("book");
    expect(unregisteredMediaAnalysisDomain("audiobook")).toBe("audiobook");
    expect(unregisteredMediaAnalysisDomain("music")).toBe("music");
    expect(unregisteredMediaAnalysisDomain("podcast")).toBe("podcast");
    expect(unregisteredMediaAnalysisDomain("creator")).toBe("creator");
    expect(unregisteredMediaAnalysisDomain("rom")).toBe("rom");
    // The adult root is bind-only: no CandidateAnalyzer matcher exists for it.
    expect(unregisteredMediaAnalysisDomain("adult")).toBeNull();
  });

  it("does not re-offer a path already attached to Mediarr", async () => {
    const movieRoot = root();
    const filePath = path.join(movieRoot, "movie.mkv");
    writeFileSync(filePath, "movie bytes");

    const [candidate] = await discoverUnregisteredMedia({
      paths: [filePath],
      roots: [
        { id: "library:movie", kind: "library", domain: "movie", path: movieRoot, writable: false },
      ],
      isRegistered: (identity) => identity.path === filePath,
    });

    expect(candidate).toMatchObject({
      status: "registered",
      path: null,
      reason: expect.stringMatching(/inventory or ownership/i),
    });
  });

  it("does not re-offer a hardlinked physical object already claimed by Mediarr", async () => {
    const movieRoot = root();
    const attached = path.join(movieRoot, "attached.mkv");
    const alias = path.join(movieRoot, "unregistered-looking-alias.mkv");
    writeFileSync(attached, "movie bytes");
    linkSync(attached, alias);
    const attachedIdentity = await statIdentity(attached);

    const [candidate] = await discoverUnregisteredMedia({
      paths: [alias],
      roots: [
        { id: "library:movie", kind: "library", domain: "movie", path: movieRoot, writable: false },
      ],
      isRegistered: (identity) =>
        identity.deviceId === attachedIdentity.deviceId &&
        identity.inode === attachedIdentity.inode,
    });

    expect(candidate).toMatchObject({ status: "registered", path: null });
  });

  it("offers one current path when two historical findings alias the same unknown object", async () => {
    const movieRoot = root();
    const first = path.join(movieRoot, "first.mkv");
    const alias = path.join(movieRoot, "second.mkv");
    writeFileSync(first, "movie bytes");
    linkSync(first, alias);

    const candidates = await discoverUnregisteredMedia({
      paths: [first, alias],
      roots: [
        { id: "library:movie", kind: "library", domain: "movie", path: movieRoot, writable: false },
      ],
      isRegistered: () => false,
    });

    expect(candidates.filter((candidate) => candidate.status === "available")).toHaveLength(1);
    expect(candidates.filter((candidate) => candidate.status === "stale")).toEqual([
      expect.objectContaining({
        reason: expect.stringMatching(/aliases another current finding/i),
      }),
    ]);
  });

  it("fails closed for symlinks, stale paths and paths outside a registered supported library root", async () => {
    const movieRoot = root();
    const outside = mkdtempSync(path.join(tmpdir(), "mediarr-unregistered-outside-"));
    const outsideFile = path.join(outside, "outside.mkv");
    const linkedDirectory = path.join(movieRoot, "linked-directory");
    writeFileSync(outsideFile, "outside bytes");
    // Windows denies ordinary file symlinks without Developer Mode. Directory junctions have the
    // same containment property and are available there without elevating the test process.
    symlinkSync(outside, linkedDirectory, process.platform === "win32" ? "junction" : "dir");

    try {
      const candidates = await discoverUnregisteredMedia({
        paths: [
          path.join(linkedDirectory, "outside.mkv"),
          outsideFile,
          path.join(movieRoot, "missing.mkv"),
        ],
        roots: [
          {
            id: "library:movie",
            kind: "library",
            domain: "movie",
            path: movieRoot,
            writable: false,
          },
        ],
        isRegistered: () => false,
      });

      expect(candidates).toHaveLength(3);
      expect(candidates.every((candidate) => candidate.status === "stale")).toBe(true);
      expect(candidates.every((candidate) => candidate.path === null)).toBe(true);
      expect(candidates.map((candidate) => candidate.reason).join(" ")).not.toContain(outside);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("normalizes the episode alias to the series operator domain", async () => {
    const seriesRoot = root();
    const filePath = path.join(seriesRoot, "Show", "Show.S01E01.mkv");
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, "episode bytes");

    const [candidate] = await discoverUnregisteredMedia({
      paths: [filePath],
      roots: [
        {
          id: "library:episode",
          kind: "library",
          domain: "episode",
          path: seriesRoot,
          writable: false,
        },
      ],
      isRegistered: () => false,
    });

    expect(candidate).toMatchObject({ status: "available", domain: "series" });
  });
});
