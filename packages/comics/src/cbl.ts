import { XMLParser } from "fast-xml-parser";

/**
 * ComicBookLover reading list (.cbl) parser. A .cbl is an XML ordered list of book references
 * (Series/Number/Volume/Year). Mediarr imports it into a canonical reading list whose items are
 * (series, issue identifier) descriptors — resolved to issue identities when/if they exist, so a
 * list can be complete before every issue is in the library. Issue numbers stay STRINGS.
 */

export interface CblBook {
  series: string;
  issueIdentifier: string;
  volume?: string | null;
  year?: string | null;
}

export interface CblList {
  name: string;
  books: CblBook[];
}

export function parseCbl(xml: string): CblList {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_", parseTagValue: false, parseAttributeValue: false });
  const doc = parser.parse(xml) as {
    ReadingList?: {
      Name?: string;
      Books?: { Book?: CblBookNode | CblBookNode[] };
    };
  };
  const root = doc.ReadingList;
  if (!root) return { name: "Imported list", books: [] };
  const rawBooks = root.Books?.Book;
  const nodes = rawBooks === undefined ? [] : Array.isArray(rawBooks) ? rawBooks : [rawBooks];
  const books: CblBook[] = nodes
    .map((n) => ({
      series: String(n["@_Series"] ?? "").trim(),
      // Number is an identifier, kept verbatim as a string (1, 1.5, "Annual 1")
      issueIdentifier: n["@_Number"] != null ? String(n["@_Number"]).trim() : "",
      volume: n["@_Volume"] != null ? String(n["@_Volume"]) : null,
      year: n["@_Year"] != null ? String(n["@_Year"]) : null,
    }))
    .filter((b) => b.series !== "");
  return { name: String(root.Name ?? "Imported list").trim() || "Imported list", books };
}

interface CblBookNode {
  "@_Series"?: string;
  "@_Number"?: string | number;
  "@_Volume"?: string | number;
  "@_Year"?: string | number;
}
