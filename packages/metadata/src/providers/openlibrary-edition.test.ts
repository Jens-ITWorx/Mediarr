import { expect, it, vi } from "vitest";
import { OpenLibraryProvider } from "./openlibrary.js";
import { openLibraryEditionFields } from "./openlibrary-edition.js";

const doc = { key: "/books/OL7353617M", isbn_13: ["9780140328721"], publishers: ["Puffin"], publish_date: "2007-09-06", number_of_pages: 96,
  covers: [12345], translation_of: "Original title", contributions: ["Someone possibly translated this"] };
it("performs one exact ISBN edition request and keeps unsupported translation credits unknown", async () => {
  const request = vi.fn(async (url: string | URL) => ({ statusCode: 200, headers: {}, url: String(url), body: Buffer.from(JSON.stringify(doc)), text: () => JSON.stringify(doc), json: () => doc }));
  const provider = new OpenLibraryProvider({ request });
  const result = await provider.fetch({ domain: "book", aliasValue: "edition-isbn:9780140328721" });
  expect(request).toHaveBeenCalledExactlyOnceWith("https://openlibrary.org/isbn/9780140328721.json", expect.objectContaining({ maxResponseBytes: 524288 }));
  expect(result.fields.editionBibliography).toMatchObject({ providerEditionId: "OL7353617M", pageCount: 96, publisher: "Puffin", originalTitle: "Original title", translators: null });
});
it("requires the returned exact edition ISBN and never promotes work medians or free-text credit guesses", () => {
  expect(() => openLibraryEditionFields({ ...doc, isbn_13: ["9780441013593"] }, "9780140328721")).toThrow();
  expect(() => openLibraryEditionFields({ ...doc, key: "/works/OL45804W" }, "9780140328721")).toThrow();
  const fields = openLibraryEditionFields({ ...doc, number_of_pages: undefined, number_of_pages_median: 123,
    contributors: [{ role: "Translator", name: "Named Translator" }, { role: "Illustrator", name: "Other Person" }] }, "9780140328721");
  expect(fields.fields.editionBibliography).toMatchObject({ pageCount: null, translators: ["Named Translator"] });
});
