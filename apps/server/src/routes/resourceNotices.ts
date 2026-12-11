import { parseRelease } from "@mediarr/release-engine";
import type { Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { WAVE1_ROUTE_AUTHORIZATION, authorizeAction } from "../plugins/auth.js";
import { hidePrivateCorrelation, isAdultRef, privacyScope } from "../services/adultScope.js";
import { posterUrlsForRefs } from "./artwork.js";
import { resourceLabels } from "./blocklist.js";

/**
 * VI085 / SN086: what a short notice in the app shows about a few library items — title, page,
 * poster (Mediarr's own artwork route) and the quality of the latest imported release. Read-only.
 * Private (adult) items are left out for a session without that scope, as are grabs that ran under
 * a private correlation. An item Mediarr cannot name is simply absent: the notice then stays
 * generic instead of guessing.
 */
const REF = /^(movie|episode):[0-9a-f-]{36}$/i;
const querySchema = z.object({ refs: z.string().min(1).max(10 * 50) });

const SOURCE_LABEL: Record<string, string> = {
  remux: "Remux",
  bluray: "Blu-ray",
  webdl: "WEB-DL",
  webrip: "WEBRip",
  hdtv: "HDTV",
  dvd: "DVD",
  sdtv: "SDTV",
  cam: "CAM",
  telesync: "TS",
};

/** "Dune.2021.2160p.WEB-DL…" → "2160p WEB-DL"; null when the release name says nothing usable. */
export function releaseQualityLabel(releaseTitle: string): string | null {
  const quality = parseRelease(releaseTitle).quality;
  const parts = [quality.resolution ? `${quality.resolution}p` : null, SOURCE_LABEL[quality.source] ?? null].filter(Boolean);
  return parts.length ? parts.join(" ") : null;
}

export function registerResourceNoticeRoutes(app: FastifyInstance, db: Db): void {
  app.get("/resource-notices", { schema: { querystring: querySchema, tags: ["library"] } }, async (req) => {
    authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.read);
    const scope = await privacyScope(req, db);
    const refs = [
      ...new Set(
        (req.query as z.infer<typeof querySchema>).refs
          .split(",")
          .map((ref) => ref.trim().toLowerCase())
          .filter((ref) => REF.test(ref) && (scope.adult || !isAdultRef(ref)))
      ),
    ].slice(0, 10);
    if (refs.length === 0) return { items: [] };
    const [labels, posters] = await Promise.all([
      resourceLabels(db, refs),
      posterUrlsForRefs(db, refs).catch(() => new Map<string, string>()),
    ]);
    let grabs = db
      .selectFrom("grabs")
      .select(["resource_ref", "release_title", "completed_at", "grabbed_at"])
      .where("resource_ref", "in", refs)
      .where("status", "=", "imported");
    if (!scope.adult) grabs = grabs.where(hidePrivateCorrelation("grabs.correlation_id"));
    const latest = new Map<string, string>();
    for (const row of await grabs.orderBy("grabbed_at", "desc").limit(50).execute())
      if (row.resource_ref && !latest.has(row.resource_ref)) latest.set(row.resource_ref, row.release_title);
    return {
      items: refs.flatMap((ref) => {
        const label = labels.get(ref);
        if (!label) return [];
        const release = latest.get(ref);
        return [
          {
            ref,
            title: label.title,
            href: label.href,
            posterUrl: posters.get(ref) ?? null,
            quality: release ? releaseQualityLabel(release) : null,
          },
        ];
      }),
    };
  });
}
