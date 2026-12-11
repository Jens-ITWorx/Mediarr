export interface LibraryReturnPosition {
  scrollY: number;
  libraryId?: string;
  href?: string;
  relativeTop?: number;
}

export interface LibraryReturnRecord extends LibraryReturnPosition {
  entryKey: string;
  queryKey: string;
  capturedAt: number;
}

const MAX_RECORDS = 64;
const records = new Map<string, LibraryReturnRecord>();
const recordKey = (entryKey: string, queryKey: string) => `${entryKey}\u0000${queryKey}`;

export function libraryHistoryEntryKey(state: unknown): string | undefined {
  if (!state || typeof state !== "object") return undefined;
  const value =
    (state as Record<string, unknown>).__TSR_key ?? (state as Record<string, unknown>).key;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function libraryQueryKeyIdentity(queryKey: readonly unknown[]): string {
  return JSON.stringify(queryKey);
}

export function rememberLibraryReturn(record: LibraryReturnRecord): void {
  const key = recordKey(record.entryKey, record.queryKey);
  records.delete(key);
  records.set(key, record);
  while (records.size > MAX_RECORDS) records.delete(records.keys().next().value as string);
}

export function readLibraryReturn(
  entryKey: string,
  queryKey: string
): LibraryReturnRecord | undefined {
  return records.get(recordKey(entryKey, queryKey));
}

export function forgetLibraryReturn(entryKey: string, queryKey: string): void {
  records.delete(recordKey(entryKey, queryKey));
}

export function captureLibraryReturnPosition(
  container: ParentNode,
  scrollY: number
): LibraryReturnPosition {
  const cards = Array.from(container.querySelectorAll<HTMLElement>("[data-library-id]"));
  const anchor = cards.find((element) => {
    const rect = element.getBoundingClientRect();
    return rect.bottom > 0 && rect.top < window.innerHeight;
  });
  if (!anchor) return { scrollY };
  const link = anchor.matches("a[href]")
    ? anchor
    : anchor.querySelector<HTMLAnchorElement>("a[href]");
  return {
    scrollY,
    ...(anchor.dataset.libraryId ? { libraryId: anchor.dataset.libraryId } : {}),
    ...(link?.getAttribute("href") ? { href: link.getAttribute("href")! } : {}),
    relativeTop: anchor.getBoundingClientRect().top,
  };
}

export function captureLibraryReturnForLink(
  link: HTMLAnchorElement,
  scrollY: number
): LibraryReturnPosition {
  const card = link.closest<HTMLElement>("[data-library-id]");
  const visibleAnchor =
    card ?? link.closest<HTMLElement>("[data-library-card], article, li") ?? link;
  return {
    scrollY,
    ...(card?.dataset.libraryId ? { libraryId: card.dataset.libraryId } : {}),
    ...(link.getAttribute("href") ? { href: link.getAttribute("href")! } : {}),
    relativeTop: visibleAnchor.getBoundingClientRect().top,
  };
}

function exactHrefAnchor(container: ParentNode, href: string): HTMLAnchorElement | undefined {
  return Array.from(container.querySelectorAll<HTMLAnchorElement>("a[href]")).find(
    (anchor) => anchor.getAttribute("href") === href
  );
}

export function libraryReturnTarget(
  container: ParentNode,
  record: LibraryReturnRecord
): HTMLElement | undefined {
  const cards = Array.from(container.querySelectorAll<HTMLElement>("[data-library-id]"));
  if (record.libraryId) {
    const card = cards.find(
      (element) =>
        element.dataset.libraryId === record.libraryId &&
        (!record.href ||
          (element.matches("a[href]") ? element : element.querySelector("a[href]"))?.getAttribute(
            "href"
          ) === record.href)
    );
    if (card) return card;
  }
  if (!record.href) return undefined;
  const anchor = exactHrefAnchor(container, record.href);
  return anchor?.closest<HTMLElement>("[data-library-card], article, li") ?? anchor;
}

export function alignLibraryReturn(container: ParentNode, record: LibraryReturnRecord): boolean {
  const target = libraryReturnTarget(container, record);
  if (target && record.relativeTop !== undefined) {
    window.scrollTo({
      top: Math.max(0, window.scrollY + target.getBoundingClientRect().top - record.relativeTop),
      behavior: "instant",
    });
    return true;
  }
  window.scrollTo({ top: record.scrollY, behavior: "instant" });
  return false;
}
