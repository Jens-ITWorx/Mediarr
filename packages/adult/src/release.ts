import {
  classifyQuality,
  parseRelease,
  type DomainMatcher,
  type ParsedRelease,
  type QualityName,
} from "@mediarr/release-engine";

/**
 * Adult release identity (master TODO 258). Scene releases are named
 * `Studio.YY.MM.DD.Performer.Name.Scene.Title.XXX.1080p.MP4-GRP`: the generic parser misses the
 * two-digit-year date and classifies the quality as Unknown (no source token), so the adult domain
 * supplies its own identity check and quality reading. Ambiguity is a rejection (review), never a
 * guess: a scene release without a date or a recognised studio is not matched automatically.
 */
export interface ParsedAdultRelease {
  studioTokens: string[];
  /** YYYY-MM-DD, or null when the title carries no valid date */
  date: string | null;
  /** tokens after the date and before `XXX` or the first technical token */
  nameTokens: string[];
  resolution: 2160 | 1080 | 720 | 576 | 480 | null;
  group: string | null;
}

const TECH = /^(xxx|2160p|1080p|720p|576p|480p|4k|uhd|mp4|mkv|wmv|avi|web|webrip|web-?dl|hevc|x264|x265|h264|h265|hdr|sd|hd|fhd)$/i;
const EXT = /\.(mp4|mkv|wmv|avi|m4v|mov)$/i;

const fold = (value: string) => value.normalize("NFKD").replace(/[^a-z0-9]/gi, "").toLowerCase();

export function parseAdultRelease(raw: string, now = new Date()): ParsedAdultRelease {
  let title = raw.trim().replace(EXT, "");
  let group: string | null = null;
  const trailing = /-([A-Za-z0-9][A-Za-z0-9_]{1,30})$/.exec(title);
  if (trailing) {
    group = trailing[1]!;
    title = title.slice(0, trailing.index);
  }
  const tokens = title.split(/[.\s_]+/).filter(Boolean);
  const resolutionToken = tokens.find((token) => /^(2160|1080|720|576|480)p$/i.test(token));
  const resolution = resolutionToken
    ? (Number(resolutionToken.slice(0, -1)) as ParsedAdultRelease["resolution"])
    : tokens.some((token) => /^(4k|uhd)$/i.test(token))
      ? 2160
      : null;
  const currentYear = now.getUTCFullYear() % 100;
  let date: string | null = null;
  let studioTokens = tokens;
  let rest: string[] = [];
  for (let i = 0; i + 2 < tokens.length; i++) {
    const [y, m, d] = [tokens[i]!, tokens[i + 1]!, tokens[i + 2]!];
    if (!/^(\d{2}|\d{4})$/.test(y) || !/^\d{2}$/.test(m) || !/^\d{2}$/.test(d)) continue;
    const month = Number(m);
    const day = Number(d);
    if (month < 1 || month > 12 || day < 1 || day > 31) continue;
    const year =
      y.length === 4 ? Number(y) : Number(y) > currentYear + 1 ? 1900 + Number(y) : 2000 + Number(y);
    if (year < 1970) continue;
    date = `${year}-${m}-${d}`;
    studioTokens = tokens.slice(0, i);
    rest = tokens.slice(i + 3);
    break;
  }
  if (!date) {
    // No date: everything before XXX/the first tech token is the name.
    const end = tokens.findIndex((token) => TECH.test(token));
    return {
      studioTokens: [],
      date: null,
      nameTokens: end === -1 ? tokens : tokens.slice(0, end),
      resolution,
      group,
    };
  }
  const end = rest.findIndex((token) => TECH.test(token));
  return {
    studioTokens,
    date,
    nameTokens: end === -1 ? rest : rest.slice(0, end),
    resolution,
    group,
  };
}

/**
 * Adult scene and movie releases are web-sourced and rarely carry a source token: a known
 * resolution without one reads as WEB-DL, so the normal allowed/cutoff/upgrade ladder applies.
 */
export function adultQuality(parsed: ParsedRelease, rawTitle: string): QualityName {
  const generic = classifyQuality(parsed.quality);
  if (generic !== "Unknown") return generic;
  const resolution = parsed.quality.resolution ?? parseAdultRelease(rawTitle).resolution;
  if (resolution === null) return "Unknown";
  return classifyQuality({ source: "webdl", resolution });
}

export interface AdultSceneIdentity {
  /** studio name plus parent studio / network names and aliases */
  studioNames: string[];
  releaseDate: string | null;
  performerNames: string[];
  title: string;
  /** another wanted scene of the same studio on the same date: names must decide */
  sameDayCompetitors: number;
}

const tokenSet = (values: string[]) =>
  new Set(values.flatMap((value) => value.split(/[\s.\-_]+/)).map(fold).filter((t) => t.length > 1));

/** Identity check for a scene: studio and date must match; names decide same-day ties. */
export function adultSceneMatcher(scene: AdultSceneIdentity): DomainMatcher & {
  qualityOf(parsed: ParsedRelease, rawTitle: string): QualityName;
} {
  const studios = new Set(scene.studioNames.map(fold).filter(Boolean));
  return {
    qualityOf: adultQuality,
    matchIdentity(_parsed, rawTitle) {
      const release = parseAdultRelease(rawTitle);
      if (!release.date) return { ok: false, reason: "scene release has no date; review it manually" };
      const studio = fold(release.studioTokens.join(""));
      if (!studio || !studios.has(studio))
        return { ok: false, reason: "studio does not match", evidence: { studio: release.studioTokens.join(" ") } };
      // Without a known release date a studio match alone could be any scene: review, never guess.
      if (!scene.releaseDate)
        return { ok: false, reason: "the scene has no release date; review releases manually" };
      if (release.date !== scene.releaseDate)
        return { ok: false, reason: `release date ${release.date} is not ${scene.releaseDate}` };
      const names = tokenSet(release.nameTokens);
      const performers = tokenSet(scene.performerNames);
      const titleTokens = tokenSet([scene.title]);
      const hits = (wanted: Set<string>) =>
        wanted.size ? [...wanted].filter((token) => names.has(token)).length / wanted.size : 0;
      const performerScore = hits(performers);
      const titleScore = hits(titleTokens);
      const evidence = { studio, date: release.date, performerScore, titleScore };
      // Other scenes of the same studio and day may be unknown here (a performer follow only
      // knows its own scenes), so a performer or title token must always confirm the scene.
      if (Math.max(performerScore, titleScore) === 0)
        return { ok: false, reason: "no performer or title of the scene appears in the release", evidence };
      if (scene.sameDayCompetitors > 0 && Math.max(performerScore, titleScore) < 0.6)
        return {
          ok: false,
          reason: "another wanted scene of this studio has the same date; the names do not decide",
          evidence,
        };
      return { ok: true, evidence };
    },
  };
}

export interface AdultMovieIdentity {
  title: string;
  year: number | null;
  studioNames: string[];
}

/** Identity check for a movie: title tokens (without XXX) and year within one. */
export function adultMovieMatcher(movie: AdultMovieIdentity): DomainMatcher & {
  qualityOf(parsed: ParsedRelease, rawTitle: string): QualityName;
} {
  const wanted = tokenSet([movie.title]);
  return {
    qualityOf: adultQuality,
    matchIdentity(parsed, rawTitle) {
      const generic = parsed.title ? parsed : parseRelease(rawTitle);
      const got = tokenSet([generic.title.replace(/\bxxx\b/gi, "")]);
      const covered = wanted.size ? [...wanted].filter((token) => got.has(token)).length / wanted.size : 0;
      const extra = got.size ? [...got].filter((token) => !wanted.has(token)).length / got.size : 1;
      if (covered < 1 || extra > 0.5) return { ok: false, reason: "title does not match", evidence: { covered } };
      if (movie.year !== null && generic.year !== null && Math.abs(generic.year - movie.year) > 1)
        return { ok: false, reason: `year ${generic.year} is not ${movie.year}` };
      return { ok: true, evidence: { covered } };
    },
  };
}
