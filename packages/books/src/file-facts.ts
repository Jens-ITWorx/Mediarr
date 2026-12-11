import path from "node:path";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { EpubCoverZip } from "./epub-cover-zip.js";

export interface BookDocumentFacts {
  status: "verified" | "unknown";
  format: "epub" | "pdf" | null;
  pageCount: number | null;
  pageCountSource: "pdf-page-tree" | "epub-page-list" | "epub-ncx-page-list" | null;
  drm: {
    status: "detected" | "clear" | "unknown";
    evidence:
      | "pdf-password-required"
      | "pdf-encryption-filter"
      | "pdf-no-encryption-filter"
      | "epub-resource-encryption"
      | "epub-no-resource-encryption"
      | "epub-font-obfuscation-only"
      | null;
  };
  checkedAt: string | null;
  reason: string | null;
}
export function unknownBookDocumentFacts(
  format: "epub" | "pdf" | null,
  reason: string
): BookDocumentFacts {
  return {
    status: "unknown",
    format,
    pageCount: null,
    pageCountSource: null,
    drm: { status: "unknown", evidence: null },
    checkedAt: null,
    reason,
  };
}
const array = <T>(value: T | T[] | undefined): T[] =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];
type Xml = Record<string, unknown>;
const record = (value: unknown): Xml =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Xml) : {};
function at(value: unknown, ...keys: string[]): unknown {
  for (const key of keys) value = record(value)[key];
  return value;
}
const elements = (value: unknown): Xml[] => array(value).map(record);
function xml(text: string): Xml {
  if (text.length > 1_048_576 || /<!DOCTYPE|<!ENTITY/i.test(text)) throw new Error("xml-budget");
  let depth = 0;
  let tags = 0;
  for (const token of text.matchAll(/<\/?[A-Za-z_][^>]*>/g)) {
    if (++tags > 10000) throw new Error("xml-budget");
    if (token[0].startsWith("</")) depth--;
    else if (!token[0].endsWith("/>")) depth++;
    if (depth > 64 || depth < 0) throw new Error("xml-budget");
  }
  if (XMLValidator.validate(text) !== true) throw new Error("xml-invalid");
  return new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    removeNSPrefix: true,
    processEntities: false,
  }).parse(text) as Xml;
}
function internal(base: string, href: unknown): string | null {
  if (
    typeof href !== "string" ||
    href.length > 2048 ||
    /[\\\u0000-\u001f]|^[a-z][a-z0-9+.-]*:|^\//i.test(href)
  )
    return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(href.split("#")[0]!);
  } catch {
    return null;
  }
  if (/[\\\u0000-\u001f]|^[a-z][a-z0-9+.-]*:|^\//i.test(decoded)) return null;
  const result = path.posix.normalize(path.posix.join(base, decoded));
  return result === ".." || result.startsWith("../") ? null : result;
}
const FONT_ALGORITHMS = new Set([
  "http://www.idpf.org/2008/embedding",
  "http://ns.adobe.com/pdf/enc#RC",
]);
const FONT_TYPES = new Set([
  "font/otf",
  "font/ttf",
  "font/woff",
  "font/woff2",
  "application/vnd.ms-opentype",
  "application/font-sfnt",
  "application/font-woff",
]);

/** Reads only bounded ZIP directory/selected XML, never full book content or guessed chapter counts. */
export async function inspectEpubDocumentFacts(
  file: string,
  signal?: AbortSignal
): Promise<BookDocumentFacts> {
  signal?.throwIfAborted();
  let zip: EpubCoverZip | undefined;
  try {
    zip = await EpubCoverZip.open(file);
    const read = async (entryName: string) => {
      signal?.throwIfAborted();
      const entry = zip!.getEntry(entryName);
      if (!entry) throw new Error("missing-entry");
      const value = await zip!.readText(entry, 1_048_576, "document facts");
      signal?.throwIfAborted();
      return value;
    };
    if ((await read("mimetype")).trim() !== "application/epub+zip") throw new Error("not-epub");
    const container = xml(await read("META-INF/container.xml"));
    const roots = elements(at(container, "container", "rootfiles", "rootfile"));
    if (roots.length !== 1) throw new Error("ambiguous-opf");
    const opf = internal("", roots[0]?.["@_full-path"]);
    if (!opf) throw new Error("invalid-opf");
    const pkg = xml(await read(opf)).package as Xml | undefined;
    if (!pkg || !["2.0", "3.0"].includes(String(pkg["@_version"])))
      throw new Error("unsupported-epub");
    const base = path.posix.dirname(opf);
    const items = elements(at(pkg, "manifest", "item"));
    const byId = new Map<string, { path: string; type: string; properties: string[] }>();
    for (const item of items) {
      const target = internal(base, item["@_href"]);
      if (
        !target ||
        typeof item["@_id"] !== "string" ||
        typeof item["@_media-type"] !== "string" ||
        byId.has(item["@_id"])
      )
        throw new Error("invalid-manifest");
      byId.set(item["@_id"], {
        path: target,
        type: item["@_media-type"],
        properties: String(item["@_properties"] ?? "").split(/\s+/),
      });
    }
    const spine = elements(at(pkg, "spine", "itemref"));
    if (
      !spine.length ||
      spine.some(
        (item) =>
          typeof item["@_idref"] !== "string" ||
          !zip!.getEntry(byId.get(item["@_idref"])?.path ?? "")
      )
    )
      throw new Error("invalid-spine");
    const result: BookDocumentFacts = {
      status: "verified",
      format: "epub",
      pageCount: null,
      pageCountSource: null,
      drm: { status: "clear", evidence: "epub-no-resource-encryption" },
      checkedAt: new Date().toISOString(),
      reason: "epub-pagination-unavailable",
    };
    if (zip.getEntry("META-INF/encryption.xml")) {
      const encryption = xml(await read("META-INF/encryption.xml"));
      const entries = elements(at(encryption, "encryption", "EncryptedData"));
      if (!entries.length) throw new Error("invalid-encryption");
      let fontsOnly = true;
      for (const entry of entries) {
        const algorithm = at(entry, "EncryptionMethod", "@_Algorithm");
        const resource = internal("", at(entry, "CipherData", "CipherReference", "@_URI"));
        if (typeof algorithm !== "string" || !resource || !zip.getEntry(resource))
          throw new Error("invalid-encryption");
        const font = [...byId.values()].some(
          (item) => item.path === resource && FONT_TYPES.has(item.type)
        );
        if (FONT_ALGORITHMS.has(algorithm)) {
          if (!font) throw new Error("invalid-font-obfuscation");
        } else fontsOnly = false;
      }
      result.drm = fontsOnly
        ? { status: "clear", evidence: "epub-font-obfuscation-only" }
        : { status: "detected", evidence: "epub-resource-encryption" };
    } else if (zip.getEntry("META-INF/rights.xml") || zip.getEntry("META-INF/license.lcpl")) {
      result.drm = { status: "unknown", evidence: null };
      result.reason = "epub-rights-without-encryption-evidence";
    }
    // A page-list is an explicit file pagination declaration, not the number of spine chapters.
    try {
      const navs = [...byId.values()].filter((item) => item.properties.includes("nav"));
      let links: string[] = [];
      let pageBase = base;
      if (navs.length === 1) {
        const nav = xml(await read(navs[0]!.path));
        const pages = elements(at(nav, "html", "body", "nav")).filter((entry) =>
          String(entry["@_type"] ?? "")
            .split(/\s+/)
            .includes("page-list")
        );
        if (pages.length === 1) {
          const walk = (node: unknown) => {
            if (!node || typeof node !== "object") return;
            if (Array.isArray(node)) {
              node.forEach(walk);
              return;
            }
            const value = node as Xml;
            for (const anchor of elements(value.a))
              if (typeof anchor["@_href"] === "string") links.push(anchor["@_href"]);
            for (const [key, child] of Object.entries(value))
              if (key !== "a" && !key.startsWith("@_")) walk(child);
          };
          walk(pages[0]);
          pageBase = path.posix.dirname(navs[0]!.path);
        }
      } else if (navs.length === 0) {
        const toc = at(pkg, "spine", "@_toc");
        const ncx = typeof toc === "string" ? byId.get(toc) : undefined;
        if (ncx?.type === "application/x-dtbncx+xml") {
          const doc = xml(await read(ncx.path));
          const targets = elements(at(doc, "ncx", "pageList", "pageTarget"));
          const hrefs = targets.map((entry) => at(entry, "content", "@_src"));
          if (hrefs.some((href) => typeof href !== "string")) throw new Error("invalid-page-list");
          links = hrefs.filter((href): href is string => typeof href === "string");
          pageBase = path.posix.dirname(ncx.path);
          if (links.length) result.pageCountSource = "epub-ncx-page-list";
        }
      }
      if (
        links.length > 0 &&
        links.length <= 10000 &&
        new Set(links).size === links.length &&
        links.every((href) => {
          const target = internal(pageBase, href);
          return target !== null && zip!.getEntry(target) !== null;
        })
      ) {
        result.pageCount = links.length;
        result.pageCountSource ??= "epub-page-list";
        if (result.drm.status !== "unknown") result.reason = null;
      } else result.pageCountSource = null;
    } catch {
      /* Pagination failure never clears separate encryption evidence. */
    }
    signal?.throwIfAborted();
    return result;
  } catch {
    signal?.throwIfAborted();
    return unknownBookDocumentFacts("epub", "epub-inspection-unavailable");
  } finally {
    await zip?.close();
  }
}
