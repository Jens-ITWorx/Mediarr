import path from "node:path";
import { lstat } from "node:fs/promises";
import { sql, type Db } from "@mediarr/database";
import { NamingEngine } from "@mediarr/naming";
import { containPath, type RegisteredRoot } from "@mediarr/workbench";
import { creatorFolder } from "./creatorArtwork.js";
import { readRecordedArtworkFile, type LocalArtwork } from "./local-artwork.js";

type Kind = "poster" | "backdrop";
type Asset = { id: string; path: string; size_bytes: number; mtime: string | null; inode: string | null };
type Candidate = { image: Asset; binding: Asset; context: string };
const IMAGE = /\.(?:jpe?g|png|webp|gif)$/i;
const inside = (root: string, file: string) => {
  const relative = path.relative(path.resolve(root), path.resolve(file));
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};
const allowedRoots = (roots: RegisteredRoot[]) => roots.filter(root => root.kind === "library" && root.domain === "creator");
async function atPath(db: Db, target: string): Promise<Asset | undefined> {
  return db.selectFrom("file_assets").select(["id", "path", "size_bytes", "mtime", "inode"])
    .where("path", "=", target).where("missing_since", "is", null).executeTakeFirst();
}

/** Stored identity/snapshot evidence only. Never calls an extractor or accepts a URL from the browser. */
async function candidate(db: Db, id: string, kind: Kind, roots: RegisteredRoot[]): Promise<Candidate | null> {
  const identity = await db.selectFrom("media_identities").select("kind").where("id", "=", id).executeTakeFirst();
  if (!allowedRoots(roots).length) return null;
  if (identity?.kind === "creator-media" && kind === "poster") {
    const media = await db.selectFrom("creator_media as m").innerJoin("file_assets as f", "f.id", "m.file_asset_id")
      .select(["m.provider_media_id", "m.url", "f.id", "f.path", "f.size_bytes", "f.mtime", "f.inode"])
      .where("m.identity_id", "=", id).where("f.missing_since", "is", null).executeTakeFirst();
    if (!media) return null;
    const snapshot = await db.selectFrom("creator_extraction_snapshots").select(["id", "source_url", "provider_media_id", sql<string | null>`case when length(assets) <= 65536 then assets else null end`.as("assets")])
      .where("media_identity_id", "=", id)
      .orderBy("captured_at", "desc").orderBy("id", "desc").limit(1).executeTakeFirst();
    if (!snapshot || snapshot.assets === null || snapshot.source_url !== media.url || snapshot.provider_media_id !== media.provider_media_id) return null;
    let assets: unknown;
    try { assets = JSON.parse(snapshot.assets); } catch { return null; }
    if (!Array.isArray(assets) || assets.length > 128) return null;
    const stem = path.basename(media.path, path.extname(media.path));
    const thumbnails = assets.filter((item): item is { kind: string; path: string } =>
      !!item && typeof item === "object" && item.kind === "thumbnail" && typeof item.path === "string" && IMAGE.test(item.path)
      && path.dirname(item.path) === path.dirname(media.path) && path.basename(item.path, path.extname(item.path)) === stem);
    if (thumbnails.length !== 1) return null;
    const image = await atPath(db, thumbnails[0]!.path);
    return image ? { image, binding: media, context: snapshot.id } : null;
  }
  if (identity?.kind !== "creator") return null;
  const creator = await db.selectFrom("creators").select(["name", "root_folder"]).where("identity_id", "=", id).executeTakeFirst();
  if (!creator) return null;
  // Two creators sharing a generated name/folder are not proof of one channel's header image.
  const names = await db.selectFrom("creators").select("identity_id").where(sql<boolean>`lower(name) = lower(${creator.name})`).limit(2).execute();
  if (names.length !== 1) return null;
  const files = await db.selectFrom("creator_media as m").innerJoin("file_assets as f", "f.id", "m.file_asset_id")
    .select(["f.id", "f.path", "f.size_bytes", "f.mtime", "f.inode"])
    .where("m.creator_identity_id", "=", id).where("f.missing_since", "is", null).orderBy("f.path").limit(8).execute();
  const matches: Candidate[] = [];
  for (const root of allowedRoots(roots)) {
    const folder = creatorFolder(new NamingEngine(), creator.name, creator.root_folder ?? root.path);
    if (!folder) continue;
    const binding = files.find(file => inside(folder, file.path));
    if (!binding) continue;
    const prefix = `${folder.replace(/\\/g, "/").replace(/\/$/, "")}/`;
    const otherClaim = await db.selectFrom("creator_media as m").innerJoin("file_assets as f", "f.id", "m.file_asset_id")
      .select("m.identity_id").where(eb => eb.or([eb("m.creator_identity_id", "!=", id), eb("m.creator_identity_id", "is", null)])).where("f.missing_since", "is", null)
      .where(sql<boolean>`substr(replace(f.path, ${String.fromCharCode(92)}, '/'), 1, length(${prefix})) = ${prefix}`).limit(1).executeTakeFirst();
    if (otherClaim) continue;
    const name = kind === "poster" ? "poster" : "fanart";
    for (const extension of [".jpg", ".png", ".webp"]) {
      const image = await atPath(db, path.posix.join(folder.replace(/\\/g, "/"), name + extension));
      if (image) matches.push({ image, binding, context: `${id}:${folder}:${kind}` });
    }
  }
  return matches.length === 1 ? matches[0]! : null;
}

async function matchesDisk(asset: Asset, roots: RegisteredRoot[]): Promise<boolean> {
  if (asset.mtime === null) return false;
  try {
    await containPath(asset.path, allowedRoots(roots));
    const stat = await lstat(asset.path, { bigint: true });
    return stat.isFile() && !stat.isSymbolicLink() && Number(stat.size) === asset.size_bytes
      && new Date(Number(stat.mtimeMs)).toISOString() === asset.mtime
      && (asset.inode === null || asset.inode === String(stat.ino));
  } catch { return false; }
}
export async function creatorDisplayArtworkFingerprint(db: Db, id: string, kind: Kind, roots: RegisteredRoot[]): Promise<string | null> {
  const found = await candidate(db, id, kind, roots);
  if (!found || !await matchesDisk(found.binding, roots) || !await matchesDisk(found.image, roots)) return null;
  return JSON.stringify(found);
}
export async function resolveCreatorDisplayArtwork(db: Db, id: string, kind: Kind, roots: RegisteredRoot[]): Promise<LocalArtwork | null> {
  const before = await creatorDisplayArtworkFingerprint(db, id, kind, roots);
  if (!before) return null;
  const found = await candidate(db, id, kind, roots);
  if (!found) return null;
  const image = await readRecordedArtworkFile(found.image.path, allowedRoots(roots));
  return image && before === await creatorDisplayArtworkFingerprint(db, id, kind, roots) ? image : null;
}
