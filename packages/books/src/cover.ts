import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import { EPUB_ENTRY_READ_LIMITS, EpubArchiveSafetyError } from "./epub-zip.js";
import { EpubCoverZip } from "./epub-cover-zip.js";

/**
 * Book cover art (§2).
 *
 * A cover is only a cover when something says so. An EPUB DECLARES its cover — via a
 * `<meta name="cover">` pointing at a manifest item, or a manifest item carrying the
 * `properties="cover-image"` attribute, or a guide reference of type `cover`. A declared cover page
 * may identify one raster image through XHTML/SVG markup. Grabbing the first image in the
 * archive would happily promote a publisher logo, a scanned barcode or an advert to cover art, so
 * that is deliberately NOT done: an undeclared image is reported as evidence, never selected.
 *
 * Provenance travels with the result, because "where did this cover come from?" is exactly the
 * question an operator asks when one looks wrong.
 */

export type CoverSource = "embedded-epub" | "provider" | "operator";

export interface ExtractedCover {
  source: CoverSource;
  /** the entry/URL the image came from — the provenance an operator can check */
  origin: string;
  mediaType: string;
  /** fixed from verified raster magic, never from an archive-controlled filename */
  extension: ".jpg" | ".png" | ".gif" | ".webp";
  bytes: Uint8Array;
}

export interface CoverEvidence {
  /** true when the file DECLARED a cover rather than merely containing images */
  declared: boolean;
  /** images present but never declared as the cover — surfaced, never silently promoted */
  undeclaredImages: string[];
  reason: string | null;
}

interface RasterType {
  extension: ExtractedCover["extension"];
  mediaType: string;
}

function rasterTypeFromMagic(bytes: Buffer): RasterType | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { extension: ".jpg", mediaType: "image/jpeg" };
  }
  if (
    bytes.length >= 8 &&
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return { extension: ".png", mediaType: "image/png" };
  }
  const gif = bytes.subarray(0, 6).toString("ascii");
  if (gif === "GIF87a" || gif === "GIF89a") {
    return { extension: ".gif", mediaType: "image/gif" };
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { extension: ".webp", mediaType: "image/webp" };
  }
  return null;
}

interface ManifestItem {
  "@_id"?: string;
  "@_href"?: string;
  "@_media-type"?: string;
  "@_properties"?: string;
}

function archiveReference(base: string, href: string): string | null {
  // Resolve only archive-relative references. Never fetch remote/data URLs from book XML.
  if (/^[a-z][a-z\d+.-]*:|^[/\\]/i.test(href)) return null;
  try {
    const decoded = decodeURIComponent(href.split(/[?#]/, 1)[0]!);
    if (decoded.includes("\\") || decoded.includes("\0") || decoded.startsWith("/")) return null;
    const resolved = path.posix.normalize(path.posix.join(base, decoded));
    return resolved === ".." || resolved.startsWith("../") ? null : resolved;
  } catch {
    return null;
  }
}

/** A declared cover page may wrap a raster in XHTML or SVG; never select arbitrary book images. */
function coverPageImages(value: unknown, depth = 0): string[] {
  if (depth > 32 || !value || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap((item) => coverPageImages(item, depth + 1));
  const found: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    if (key === "img" || key === "image") {
      for (const item of Array.isArray(child) ? child : [child]) {
        if (!item || typeof item !== "object") continue;
        const attributes = item as Record<string, unknown>;
        const href = key === "img" ? attributes["@_src"] : attributes["@_href"];
        if (typeof href === "string") found.push(href);
      }
    } else if (!key.startsWith("@_")) found.push(...coverPageImages(child, depth + 1));
  }
  return found;
}

/**
 * Extract the cover an EPUB declares. Returns `null` (with evidence) when the book declares none —
 * an honest absence beats a confident wrong picture.
 */
export async function extractEpubCover(
  filePath: string
): Promise<{ cover: ExtractedCover | null; evidence: CoverEvidence }> {
  const evidence: CoverEvidence = { declared: false, undeclaredImages: [], reason: null };
  let zip: EpubCoverZip;
  try {
    zip = await EpubCoverZip.open(filePath);
  } catch (err) {
    return {
      cover: null,
      evidence: { ...evidence, reason: `unreadable EPUB: ${(err as Error).message}` },
    };
  }

  try {
    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: "@_",
      removeNSPrefix: true,
      trimValues: true,
    });

    // locate the OPF the container points at (falling back to any .opf in the archive)
    let opfEntry = null as ReturnType<typeof zip.getEntry>;
    const container = zip.getEntry("META-INF/container.xml");
    if (container) {
      try {
        const doc = parser.parse(
          await zip.readText(container, EPUB_ENTRY_READ_LIMITS.containerXml, "container.xml")
        ) as {
          container?: { rootfiles?: { rootfile?: unknown } };
        };
        const rootfileRaw = doc.container?.rootfiles?.rootfile;
        const rootfile = (Array.isArray(rootfileRaw) ? rootfileRaw[0] : rootfileRaw) as
          Record<string, unknown> | undefined;
        const full = rootfile?.["@_full-path"];
        if (typeof full === "string") opfEntry = zip.getEntry(full);
      } catch (err) {
        if (err instanceof EpubArchiveSafetyError) {
          return {
            cover: null,
            evidence: { ...evidence, reason: `unsafe EPUB container: ${err.message}` },
          };
        }
        // fall through to the scan below
      }
    }
    opfEntry ??= zip.getEntries().find((e) => e.entryName.toLowerCase().endsWith(".opf")) ?? null;
    if (!opfEntry) {
      return { cover: null, evidence: { ...evidence, reason: "EPUB has no OPF package document" } };
    }

    const opfDir = path.posix.dirname(opfEntry.entryName);
    let manifestItems: ManifestItem[] = [];
    let metaCoverId: string | null = null;
    let guideCoverHref: string | null = null;
    let firstSpineItem: ManifestItem | undefined;
    try {
      const doc = parser.parse(
        await zip.readText(opfEntry, EPUB_ENTRY_READ_LIMITS.opf, "OPF package")
      ) as {
        package?: {
          manifest?: { item?: ManifestItem | ManifestItem[] };
          metadata?: { meta?: unknown };
          spine?: { itemref?: { "@_idref"?: string } | { "@_idref"?: string }[] };
          guide?: {
            reference?:
              { "@_type"?: string; "@_href"?: string } | { "@_type"?: string; "@_href"?: string }[];
          };
        };
      };
      const raw = doc.package?.manifest?.item;
      manifestItems = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
      const spine = doc.package?.spine?.itemref;
      const firstSpineId = (Array.isArray(spine) ? spine[0] : spine)?.["@_idref"];
      firstSpineItem = firstSpineId
        ? manifestItems.find((item) => item["@_id"] === firstSpineId)
        : undefined;
      const metaRaw = doc.package?.metadata?.meta;
      for (const meta of metaRaw === undefined
        ? []
        : Array.isArray(metaRaw)
          ? metaRaw
          : [metaRaw]) {
        const rec = meta as Record<string, unknown>;
        if (String(rec["@_name"] ?? "") === "cover")
          metaCoverId = String(rec["@_content"] ?? "") || null;
      }
      const guide = doc.package?.guide?.reference;
      guideCoverHref =
        (Array.isArray(guide) ? guide : guide ? [guide] : []).find((reference) =>
          reference["@_type"]?.split(/\s+/).includes("cover")
        )?.["@_href"] ?? null;
    } catch (err) {
      return {
        cover: null,
        evidence: { ...evidence, reason: `unreadable OPF: ${(err as Error).message}` },
      };
    }

    const images = manifestItems.filter((i) => (i["@_media-type"] ?? "").startsWith("image/"));

    // EPUB3 declares it on the manifest item; EPUB2 points at an item id from <meta name="cover">.
    const declared =
      images.find((i) => (i["@_properties"] ?? "").split(/\s+/).includes("cover-image")) ??
      (metaCoverId ? manifestItems.find((i) => i["@_id"] === metaCoverId) : undefined);

    evidence.undeclaredImages = images
      .filter((i) => i !== declared)
      .map((i) => i["@_href"] ?? "")
      .filter(Boolean)
      .slice(0, 20);

    let href = declared?.["@_href"] ?? guideCoverHref;
    // Calibre-generated anthologies can omit the OPF cover declaration while explicitly marking
    // the first spine page itself. Inspect only that bounded page, and require its affirmative
    // head metadata; being the first page or containing an image does not make it a cover.
    if (!href && firstSpineItem?.["@_media-type"] === "application/xhtml+xml") {
      const candidateHref = firstSpineItem["@_href"];
      const candidateName = candidateHref ? archiveReference(opfDir, candidateHref) : null;
      const candidate = candidateName ? zip.getEntry(candidateName) : null;
      if (candidate) {
        try {
          const page = parser.parse(
            await zip.readText(candidate, 1024 * 1024, "first spine page")
          ) as {
            html?: {
              head?: {
                meta?:
                  | { "@_name"?: string; "@_content"?: string }
                  | { "@_name"?: string; "@_content"?: string }[];
              };
            };
          };
          const raw = page.html?.head?.meta;
          const metadata = Array.isArray(raw) ? raw : raw ? [raw] : [];
          if (
            metadata.some(
              (meta) => meta["@_name"] === "calibre:cover" && meta["@_content"] === "true"
            )
          )
            href = candidateHref ?? null;
        } catch (error) {
          return {
            cover: null,
            evidence: {
              ...evidence,
              reason: `unreadable first spine page: ${(error as Error).message}`,
            },
          };
        }
      }
    }
    if (!href) {
      return {
        cover: null,
        evidence: {
          ...evidence,
          reason:
            images.length > 0
              ? "the EPUB contains images but declares no cover; an undeclared image is never promoted to cover art"
              : "the EPUB contains no images",
        },
      };
    }

    const entryName = archiveReference(opfDir, href);
    let entry = entryName ? zip.getEntry(entryName) : null;
    if (!entry) {
      return {
        cover: null,
        evidence: {
          ...evidence,
          declared: true,
          reason: `declared cover "${href}" is missing from the archive`,
        },
      };
    }

    let bytes: Buffer;
    try {
      bytes = await zip.readBytes(entry, 4 * 1024 * 1024, "cover image");
      const type = declared?.["@_media-type"] ?? "";
      if (
        !rasterTypeFromMagic(bytes) &&
        (type === "application/xhtml+xml" ||
          type === "image/svg+xml" ||
          /\.(?:x?html?|svg)$/i.test(entry.entryName))
      ) {
        if (bytes.length > 1024 * 1024) throw new Error("declared cover page exceeds XML budget");
        const references = [...new Set(coverPageImages(parser.parse(bytes.toString("utf8"))))];
        // More than one image is ambiguous (for example, a logo plus a cover); do not guess.
        if (references.length !== 1)
          throw new Error("declared cover page must identify exactly one raster image");
        const imageName = archiveReference(path.posix.dirname(entry.entryName), references[0]!);
        const imageEntry = imageName ? zip.getEntry(imageName) : null;
        if (!imageEntry)
          throw new Error("declared cover page image is missing or not archive-relative");
        entry = imageEntry;
        bytes = await zip.readBytes(entry, 4 * 1024 * 1024, "cover image");
      }
    } catch (err) {
      return {
        cover: null,
        evidence: {
          ...evidence,
          declared: true,
          reason: `declared cover is unsafe or unreadable: ${(err as Error).message}`,
        },
      };
    }
    const rasterType = rasterTypeFromMagic(bytes);
    if (!rasterType) {
      return {
        cover: null,
        evidence: {
          ...evidence,
          declared: true,
          reason: "declared cover content is not a supported JPEG, PNG, GIF, or WebP image",
        },
      };
    }

    return {
      cover: {
        source: "embedded-epub",
        origin: entry.entryName,
        mediaType: rasterType.mediaType,
        extension: rasterType.extension,
        bytes: new Uint8Array(bytes),
      },
      evidence: { ...evidence, declared: true },
    };
  } finally {
    await zip.close();
  }
}

export class CoverCollisionError extends Error {
  readonly code = "COVER_COLLISION";

  constructor(coverPath: string) {
    super(`refusing to replace existing cover "${coverPath}"`);
    this.name = "CoverCollisionError";
  }
}

/**
 * Persist a cover beside the book, named so it is unambiguous. Returns the written path; callers
 * record the provenance separately against the canonical identity.
 */
export async function writeCover(
  targetBookPath: string,
  cover: ExtractedCover
): Promise<string | null> {
  if (cover.bytes.byteLength === 0) return null;
  const bytes = Buffer.from(cover.bytes.buffer, cover.bytes.byteOffset, cover.bytes.byteLength);
  const rasterType = rasterTypeFromMagic(bytes);
  if (!rasterType || rasterType.extension !== cover.extension) {
    throw new Error("cover bytes do not match their verified raster type");
  }

  const targetDirectory = path.dirname(targetBookPath);
  const targetDirectoryStat = await fsp.stat(targetDirectory);
  if (!targetDirectoryStat.isDirectory())
    throw new Error("book target directory is not a directory");
  const coverPath = path.join(targetDirectory, `cover${rasterType.extension}`);
  const temporaryPath = path.join(targetDirectory, `.mediarr-cover-${randomUUID()}.tmp`);

  let temporaryHandle: Awaited<ReturnType<typeof fsp.open>> | null = null;
  try {
    temporaryHandle = await fsp.open(temporaryPath, "wx", 0o600);
    await temporaryHandle.writeFile(bytes);
    await temporaryHandle.sync();
    await temporaryHandle.close();
    temporaryHandle = null;
    try {
      // Publishing by hard link is an atomic, no-replace operation. A pre-existing cover or symlink
      // produces EEXIST and is never followed or overwritten.
      await fsp.link(temporaryPath, coverPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST")
        throw new CoverCollisionError(coverPath);
      throw err;
    }
    return coverPath;
  } finally {
    await temporaryHandle?.close().catch(() => undefined);
    await fsp.rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}
