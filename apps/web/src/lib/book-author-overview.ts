import { t } from "../i18n/messages.js";
import type { BookSeriesWork } from "./book-series.js";

/** OM036: ownership of one format of a work, as the author overview reports it. */
export type FormatOwnership = "present" | "wanted" | "none";

export interface AuthorOverviewWork extends BookSeriesWork {
  publishedAs: string | null;
  publishedAsId: string;
  publishedAsMonitored: boolean;
  ebook: FormatOwnership;
  audiobook: FormatOwnership;
  audiobookEditionId: string | null;
}

export interface AuthorOverview {
  author: { identityId: string; name: string; monitored: boolean };
  requestedAuthorId: string;
  pseudonyms: { identityId: string; name: string }[];
  linkCandidates: { identityId: string; name: string }[];
  works: AuthorOverviewWork[];
}

export function ownershipLabel(state: FormatOwnership): string {
  return t(state === "present" ? "authorOverview.present" : state === "wanted" ? "authorOverview.wanted" : "authorOverview.none");
}

export function ownershipTone(state: FormatOwnership): "success" | "wanted" | "neutral" {
  return state === "present" ? "success" : state === "wanted" ? "wanted" : "neutral";
}

/** Totals for the summary line: works held in each format and in both. */
export function ownershipTotals(works: readonly Pick<AuthorOverviewWork, "ebook" | "audiobook">[]) {
  return {
    works: works.length,
    ebook: works.filter((w) => w.ebook === "present").length,
    audiobook: works.filter((w) => w.audiobook === "present").length,
    both: works.filter((w) => w.ebook === "present" && w.audiobook === "present").length,
    neither: works.filter((w) => w.ebook !== "present" && w.audiobook !== "present").length,
  };
}

/** OM038: "Also known as Robert Galbraith" or null without pseudonyms. */
export function alsoKnownAsLine(pseudonyms: readonly { name: string }[]): string | null {
  if (pseudonyms.length === 0) return null;
  return t("authorOverview.alsoKnownAs", { names: pseudonyms.map((p) => p.name).join(", ") });
}
