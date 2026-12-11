/**
 * Domain- and representation-aware download category/tag derivation (M17, owner requirement).
 * A category template over {domain} and {representation} lets download clients organize by
 * version, lets Mediarr identify its OWN jobs (seed-contract ownership, cleanup gating), and
 * feeds cross-seed hints. Non-video domains use format tokens (flac, mp3-320) as the
 * representation. See docs/architecture/REPRESENTATION_MODEL.md.
 */

export interface CategoryContext {
  /** media domain key: movie|series|music|book|comic|... */
  domain: string;
  /** representation slot's clientTag or slot key, e.g. "2160p"|"1080p"|"flac"; null → generic */
  representation?: string | null;
}

/** Domain → the token used in categories (short, client-friendly). */
const DOMAIN_TOKEN: Record<string, string> = {
  movie: "movies",
  series: "tv",
  anime: "anime",
  music: "music",
  book: "books",
  audiobook: "audiobooks",
  comic: "comics",
  manga: "manga",
};

function sanitizeToken(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export const DEFAULT_CATEGORY_TEMPLATE = "mediarr-{domain}-{representation}";

/**
 * Renders a category from a template. Unknown tokens are dropped cleanly; an absent
 * representation collapses `-{representation}` so single-version setups get `mediarr-movies`,
 * not `mediarr-movies-`.
 */
export function deriveCategory(
  ctx: CategoryContext,
  template: string = DEFAULT_CATEGORY_TEMPLATE
): string {
  const domainToken = DOMAIN_TOKEN[ctx.domain] ?? sanitizeToken(ctx.domain);
  const rep = ctx.representation ? sanitizeToken(ctx.representation) : null;
  let out = template
    .replace(/\{domain\}/g, domainToken)
    .replace(/\{representation\}/g, rep ?? "");
  // collapse separators left by an empty representation token
  out = out.replace(/-{2,}/g, "-").replace(/^-+|-+$/g, "");
  return out;
}

/** True when a client category was created by Mediarr (ownership check for seed/cleanup). */
export function isMediarrCategory(category: string | null | undefined, template: string = DEFAULT_CATEGORY_TEMPLATE): boolean {
  if (!category) return false;
  const prefix = template.split("{")[0]!.replace(/-+$/, ""); // "mediarr"
  return prefix.length > 0 && category.toLowerCase().startsWith(prefix.toLowerCase());
}

/**
 * ST055: a per-client, per-domain category. The table domains group the acquisition domains the
 * orchestrator routes (book-work/book-edition → book, comic-issue/comic-volume → comic). The adult
 * domain is deliberately absent: its `mediarr-adult*` category is what keeps private jobs out of
 * shared views, so it is never editable here.
 */
export const DOMAIN_CATEGORY_DOMAINS = ["movie", "series", "music", "book", "comic", "audiobook"] as const;
export type DomainCategoryDomain = (typeof DOMAIN_CATEGORY_DOMAINS)[number];

/** The acquisition domains each table domain covers, as the orchestrator names them. */
export const DOMAIN_CATEGORY_SOURCES: Readonly<Record<DomainCategoryDomain, readonly string[]>> = {
  movie: ["movie"],
  series: ["series"],
  music: ["music"],
  book: ["book-work", "book-edition"],
  comic: ["comic-issue", "comic-volume"],
  audiobook: ["audiobook"],
};

/** app_settings key holding one client's per-domain categories. */
export const domainCategoryKey = (clientId: string) => `downloadClient.domainCategories.${clientId}`;

/** The table domain an acquisition domain belongs to, or null (adult or unknown). */
export function domainCategoryDomain(acquisitionDomain: string): DomainCategoryDomain | null {
  for (const domain of DOMAIN_CATEGORY_DOMAINS)
    if (DOMAIN_CATEGORY_SOURCES[domain].includes(acquisitionDomain)) return domain;
  return null;
}

const CATEGORY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.{}-]{0,63}$/;

/** Why a category cannot be stored, or null when it can. */
export function domainCategoryProblem(value: string): "invalid" | "reserved" | null {
  if (!CATEGORY_PATTERN.test(value) || value !== value.trim()) return "invalid";
  if (value.toLowerCase().startsWith("mediarr-adult")) return "reserved";
  return null;
}

/** Read a stored map defensively: unknown domains and invalid values are dropped. */
export function parseDomainCategories(value: unknown): Partial<Record<DomainCategoryDomain, string>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Partial<Record<DomainCategoryDomain, string>> = {};
  for (const domain of DOMAIN_CATEGORY_DOMAINS) {
    const raw = (value as Record<string, unknown>)[domain];
    if (typeof raw === "string" && domainCategoryProblem(raw) === null) out[domain] = raw;
  }
  return out;
}

/**
 * The category a grab is filed under: the domain's own category (a template, so
 * `{representation}` still works) wins over the client-wide category, which wins over the default.
 */
export function effectiveCategory(input: {
  acquisitionDomain: string;
  representation?: string | null;
  domainCategories: Partial<Record<DomainCategoryDomain, string>>;
  clientCategory: string | null;
}): { category: string; source: "domain" | "client" | "default" } {
  const domain = domainCategoryDomain(input.acquisitionDomain);
  const own = domain ? input.domainCategories[domain] : undefined;
  const ctx = { domain: input.acquisitionDomain, representation: input.representation ?? null };
  if (own) return { category: deriveCategory(ctx, own), source: "domain" };
  if (input.clientCategory) return { category: input.clientCategory, source: "client" };
  return { category: deriveCategory(ctx), source: "default" };
}
