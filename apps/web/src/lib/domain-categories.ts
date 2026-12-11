/**
 * ST055: category per domain × download client in one table. The server stores each client's own
 * per-domain category; an empty cell falls back to the client-wide category, then Mediarr's default.
 * Mirrors packages/download-clients/src/categories.ts (validation and precedence) for display only.
 */
export const CATEGORY_DOMAINS = ["movie", "series", "music", "book", "comic", "audiobook"] as const;
export type CategoryDomain = (typeof CATEGORY_DOMAINS)[number];

export interface DomainCategoryMatrix {
  domains: { domain: CategoryDomain; defaults: string[] }[];
  clients: {
    id: string;
    name: string;
    enabled: boolean;
    clientCategory: string | null;
    categories: Partial<Record<CategoryDomain, string>>;
  }[];
}

export type CategorySource = "domain" | "client" | "default";

export interface CategoryCell {
  /** what a grab for this domain is filed under; templates are shown as written */
  effective: string;
  source: CategorySource;
  /** another domain of the same client lands in the same category */
  duplicate: boolean;
}

const isDomain = (value: unknown): value is CategoryDomain => CATEGORY_DOMAINS.includes(value as CategoryDomain);

export function parseDomainCategoryMatrix(value: unknown): DomainCategoryMatrix | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (!Array.isArray(raw.domains) || !Array.isArray(raw.clients)) return null;
  const domains: DomainCategoryMatrix["domains"] = [];
  for (const item of raw.domains) {
    const row = item as Record<string, unknown> | null;
    if (!row || !isDomain(row.domain) || !Array.isArray(row.defaults)) return null;
    domains.push({ domain: row.domain, defaults: row.defaults.filter((v): v is string => typeof v === "string") });
  }
  const clients: DomainCategoryMatrix["clients"] = [];
  for (const item of raw.clients) {
    const row = item as Record<string, unknown> | null;
    if (
      !row ||
      typeof row.id !== "string" ||
      typeof row.name !== "string" ||
      typeof row.enabled !== "boolean" ||
      (row.clientCategory !== null && typeof row.clientCategory !== "string") ||
      !row.categories ||
      typeof row.categories !== "object"
    )
      return null;
    const categories: Partial<Record<CategoryDomain, string>> = {};
    for (const [domain, category] of Object.entries(row.categories as Record<string, unknown>))
      if (isDomain(domain) && typeof category === "string") categories[domain] = category;
    clients.push({ id: row.id, name: row.name, enabled: row.enabled, clientCategory: row.clientCategory as string | null, categories });
  }
  return { domains, clients };
}

const CATEGORY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _.{}-]{0,63}$/;

/** Message key suffix for a cell that cannot be saved, or null when it can (empty clears it). */
export function categoryCellProblem(value: string): "invalid" | "reserved" | null {
  if (value === "") return null;
  if (!CATEGORY_PATTERN.test(value) || value !== value.trim()) return "invalid";
  if (value.toLowerCase().startsWith("mediarr-adult")) return "reserved";
  return null;
}

/** Effective category per domain for one client, with duplicates within that client marked. */
export function clientCategoryCells(
  matrix: DomainCategoryMatrix,
  client: DomainCategoryMatrix["clients"][number],
  draft: Partial<Record<CategoryDomain, string>> = {}
): Record<CategoryDomain, CategoryCell> {
  const cells = {} as Record<CategoryDomain, CategoryCell>;
  for (const { domain, defaults } of matrix.domains) {
    const own = (draft[domain] ?? client.categories[domain] ?? "").trim();
    const cell: CategoryCell = own
      ? { effective: own, source: "domain", duplicate: false }
      : client.clientCategory
        ? { effective: client.clientCategory, source: "client", duplicate: false }
        : { effective: defaults.join(" / "), source: "default", duplicate: false };
    cells[domain] = cell;
  }
  const counts = new Map<string, number>();
  for (const cell of Object.values(cells)) {
    const key = cell.effective.toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const cell of Object.values(cells)) cell.duplicate = (counts.get(cell.effective.toLowerCase()) ?? 0) > 1;
  return cells;
}

/** Only the cells the operator changed, in the shape the server accepts (empty → null clears). */
export function changedCells(
  client: DomainCategoryMatrix["clients"][number],
  draft: Partial<Record<CategoryDomain, string>>
): Partial<Record<CategoryDomain, string | null>> {
  const out: Partial<Record<CategoryDomain, string | null>> = {};
  for (const domain of CATEGORY_DOMAINS) {
    const next = draft[domain];
    if (next === undefined) continue;
    const trimmed = next.trim();
    if (trimmed === (client.categories[domain] ?? "")) continue;
    out[domain] = trimmed === "" ? null : trimmed;
  }
  return out;
}
