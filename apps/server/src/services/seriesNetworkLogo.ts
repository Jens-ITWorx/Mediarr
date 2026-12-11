import { createHash } from "node:crypto";
import { sql, type Db } from "@mediarr/database";
import { z } from "zod";

/** Only the network on the exact stored series response may supply its raster logo.
 * TMDB image contract: https://developer.themoviedb.org/docs/image-basics */
export const seriesNetworkLogoValue = z
  .object({
    networkId: z.string().regex(/^[1-9]\d{0,15}$/),
    name: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((value) => !/[\u0000-\u001f\u007f]/u.test(value)),
    path: z.string().regex(/^\/[A-Za-z0-9_-]{1,100}\.png$/),
  })
  .strict();

/** Bound decoded size and PNG structure without invoking an external tool or accepting SVG/APNG. */
export function isSeriesNetworkLogoPng(body: Buffer): boolean {
  if (
    body.length < 57 ||
    body.length > 1024 * 1024 ||
    !body.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return false;
  let offset = 8,
    chunks = 0,
    sawData = false;
  while (offset + 12 <= body.length && ++chunks <= 128) {
    const length = body.readUInt32BE(offset),
      type = body.toString("ascii", offset + 4, offset + 8);
    if (length > body.length - offset - 12 || !/^[A-Za-z]{4}$/.test(type)) return false;
    if (chunks === 1) {
      if (type !== "IHDR" || length !== 13) return false;
      const width = body.readUInt32BE(offset + 8),
        height = body.readUInt32BE(offset + 12);
      if (width < 1 || width > 1024 || height < 1 || height > 1024) return false;
    } else if (type === "IHDR") return false;
    if (["acTL", "fcTL", "fdAT"].includes(type)) return false;
    if (type === "IDAT") sawData = true;
    if (type === "IEND") return length === 0 && sawData && offset + 12 === body.length;
    offset += length + 12;
  }
  return false;
}

/** No GET-side metadata lookup: this projects existing, identity-bound provider evidence only. */
export async function readSeriesNetworkLogo(db: Db, seriesId: string) {
  if (!z.uuid().safeParse(seriesId).success) return null;
  const series = await db
    .selectFrom("series")
    .select("identity_id")
    .where("identity_id", "=", seriesId)
    .executeTakeFirst();
  if (!series) return null;
  const aliases = await db
    .selectFrom("external_aliases")
    .select(["value", "verified_at", "confidence"])
    .where("identity_id", "=", seriesId)
    .where("provider", "=", "tmdb")
    .where("namespace", "=", "series")
    .limit(2)
    .execute();
  if (
    aliases.length !== 1 ||
    !aliases[0]!.verified_at ||
    !Number.isFinite(aliases[0]!.confidence) ||
    aliases[0]!.confidence < 0.7 ||
    !/^[1-9]\d{0,15}$/.test(aliases[0]!.value)
  )
    return null;
  const alias = aliases[0]!;
  const [other, conflict, fields] = await Promise.all([
    db
      .selectFrom("external_aliases")
      .select("id")
      .where("provider", "=", "tmdb")
      .where("namespace", "=", "series")
      .where("value", "=", alias.value)
      .where("identity_id", "!=", seriesId)
      .executeTakeFirst(),
    db
      .selectFrom("identity_conflicts")
      .select("id")
      .where("provider", "=", "tmdb")
      .where("namespace", "=", "series")
      .where("value", "=", alias.value)
      .where("status", "=", "open")
      .executeTakeFirst(),
    db
      .selectFrom("metadata_fields")
      .select([
        "field",
        "source_provider",
        "source_id",
        "fetched_at",
        "confidence",
        "stale",
        "locked",
        sql<string | null>`case when length(value)<=4096 then value else null end`.as("value"),
      ])
      .where("identity_id", "=", seriesId)
      .where("field", "in", ["network", "networkLogo"])
      .orderBy("field")
      .limit(3)
      .execute(),
  ]);
  if (
    other ||
    conflict ||
    fields.length !== 2 ||
    fields.some(
      (field) =>
        !field.value ||
        field.source_provider !== "tmdb" ||
        field.source_id !== alias.value ||
        field.stale !== 0 ||
        !Number.isFinite(field.confidence) ||
        field.confidence < 0.7 ||
        !Number.isFinite(Date.parse(field.fetched_at)) ||
        Date.parse(field.fetched_at) > Date.now()
    )
  )
    return null;
  const label = fields.find((field) => field.field === "network"),
    artwork = fields.find((field) => field.field === "networkLogo");
  if (!label?.value || !artwork?.value || label.fetched_at !== artwork.fetched_at) return null;
  try {
    const value = seriesNetworkLogoValue.safeParse(JSON.parse(artwork.value));
    if (!value.success || JSON.parse(label.value) !== value.data.name) return null;
    const revision = createHash("sha256")
      .update(JSON.stringify({ seriesId, alias, fields }))
      .digest("hex");
    return {
      name: value.data.name,
      networkId: value.data.networkId,
      remoteUrl: `https://image.tmdb.org/t/p/w185${value.data.path}`,
      url: `/api/v1/artwork/network/${seriesId}?v=${revision}`,
      revision,
    };
  } catch {
    return null;
  }
}
