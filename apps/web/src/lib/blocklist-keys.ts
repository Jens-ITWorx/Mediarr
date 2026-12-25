/** One query key for a Blocklist page, shared by the panel and the Activity tab count. */
export function blocklistQueryKey(offset: number, text: string, source: string, before: string | null) {
  return ["blocklist", offset, text, source, before] as const;
}

/** The unfiltered first page: its total is the Blocklist tab's count. */
export const BLOCKLIST_FIRST_PAGE_KEY = blocklistQueryKey(0, "", "", null);
