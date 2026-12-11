import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { EffectCapability } from "@mediarr/effects";
import type { Db } from "@mediarr/database";
import type { ExtractorProvider } from "@mediarr/creator";
import { NamingEngine } from "@mediarr/naming";
import type { HttpRequester } from "@mediarr/networking";
import {
  ImportExecutor,
  planImport,
  reconcileImportedFiles,
  type ImportPolicy,
} from "@mediarr/storage";

/**
 * Channel/playlist artwork (master TODO 316): the creator folder gets `poster` (avatar) and `fanart`
 * (banner) images that media servers pick up. Images come over the public guarded HTTP client
 * (images only, bounded size), land through the journaled import, and never replace artwork that is
 * already there. A folder template that depends on the item (not only on the creator) has no single
 * creator folder, so nothing is placed.
 */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const IMAGE_TYPES: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
};

export function creatorFolder(
  naming: NamingEngine,
  creatorName: string,
  root: string
): string | null {
  const render = (title: string, mediaId: string, date: string | null) =>
    naming
      .creator({ creator: creatorName, title, date, mediaId, kind: "video", extension: ".mp4" })
      .folders.join("/");
  const a = render("Artwork probe A", "probe-a", "2001-01-01");
  const b = render("Artwork probe B", "probe-b", "2002-02-02");
  if (a !== b || !a) return null;
  return `${root.replace(/\\/g, "/").replace(/\/+$/, "")}/${a}`;
}

/** The image's own bytes must match its declared type (JPEG, PNG or WebP magic). */
async function looksLikeImage(file: string, type: string): Promise<boolean> {
  const handle = await open(file, "r");
  try {
    const head = Buffer.alloc(12);
    await handle.read(head, 0, 12, 0);
    if (type === "image/jpeg") return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    if (type === "image/png")
      return head
        .subarray(0, 8)
        .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    if (type === "image/webp")
      return (
        head.subarray(0, 4).toString("latin1") === "RIFF" &&
        head.subarray(8, 12).toString("latin1") === "WEBP"
      );
    return false;
  } finally {
    await handle.close();
  }
}

async function exists(file: string) {
  return stat(file).then(
    () => true,
    () => false
  );
}

export async function placeCreatorArtwork(deps: {
  db: Db;
  extractor: Pick<ExtractorProvider, "sourceArtwork">;
  http: HttpRequester;
  creatorId: string;
  sourceUrl: string;
  libraryRoot: string;
  importPolicy: ImportPolicy;
  authorizeWrite: () => Promise<EffectCapability | null>;
  naming?: NamingEngine;
}): Promise<{ placed: string[]; skipped: string[] }> {
  const placed: string[] = [];
  const skipped: string[] = [];
  const creator = await deps.db
    .selectFrom("creators")
    .select(["name", "root_folder"])
    .where("identity_id", "=", deps.creatorId)
    .executeTakeFirst();
  if (!creator || !deps.extractor.sourceArtwork || !deps.http.downloadToFile)
    return { placed, skipped: ["artwork unavailable"] };
  const folder = creatorFolder(
    deps.naming ?? new NamingEngine(),
    creator.name,
    creator.root_folder ?? deps.libraryRoot
  );
  if (!folder) return { placed, skipped: ["the creator folder template depends on the item"] };
  const artwork = await deps.extractor.sourceArtwork(deps.sourceUrl);
  const staging = await mkdtemp(path.join(tmpdir(), "mediarr-creator-art-"));
  try {
    for (const [name, url] of [
      ["poster", artwork.avatarUrl],
      ["fanart", artwork.bannerUrl],
    ] as const) {
      if (!url) {
        skipped.push(`${name}: none offered`);
        continue;
      }
      if (
        (
          await Promise.all(
            Object.values(IMAGE_TYPES).map((ext) => exists(`${folder}/${name}${ext}`))
          )
        ).some(Boolean)
      ) {
        skipped.push(`${name}: already present`);
        continue;
      }
      const scratch = path.join(staging, `${name}.download`);
      const response = await deps.http
        .downloadToFile(url, scratch, {
          method: "GET",
          maxResponseBytes: MAX_IMAGE_BYTES,
          timeoutMs: 60_000,
        })
        .catch(() => null);
      const type = String(response?.headers["content-type"] ?? "")
        .split(";")[0]!
        .trim()
        .toLowerCase();
      const ext = IMAGE_TYPES[type];
      if (!response || !ext || !(await looksLikeImage(scratch, type))) {
        skipped.push(`${name}: not a JPEG/PNG/WebP image`);
        continue;
      }
      const plan = await planImport({
        authorizeProbe: deps.authorizeWrite,
        files: [{ sourcePath: scratch, targetPath: `${folder}/${name}${ext}`, role: "media" }],
        policy: deps.importPolicy,
        preserveSource: false,
      });
      const executor = new ImportExecutor(deps.db, { authorizeWrite: deps.authorizeWrite });
      await executor.createPlan(plan);
      const report = await executor.execute(plan.id);
      if (report.status !== "completed") {
        skipped.push(`${name}: import ${report.status}`);
        continue;
      }
      await reconcileImportedFiles(deps.db, plan.id);
      placed.push(`${name}${ext}`);
    }
    if (artwork.avatarUrl)
      await deps.db
        .updateTable("creators")
        .set({ image_url: artwork.avatarUrl })
        .where("identity_id", "=", deps.creatorId)
        .where("image_url", "is", null)
        .execute();
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return { placed, skipped };
}
