import { englishCatalog, type MessageKey } from "./messages.js";

/**
 * Test helper for source-conformance tests written before the W13 catalog conversion: returns the
 * source with every `t("key")` / `tr("key")` call showing its English template instead of the key,
 * so assertions on user-visible English (`toContain('"Reconstruct new Movie"')`) keep checking the
 * text the page actually renders. Never evaluate the returned source.
 */
export function withEnglishCatalog(source: string): string {
  return source.replace(
    /\b(tr?)\("([A-Za-z0-9_]+\.[A-Za-z0-9_.]+)"/g,
    (match, fn: string, key: string) =>
      key in englishCatalog ? `${fn}(${JSON.stringify(englishCatalog[key as MessageKey])}` : match
  );
}
