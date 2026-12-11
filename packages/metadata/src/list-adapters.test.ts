import { describe, it, expect } from "vitest";
import type { ListSourcesTable } from "@mediarr/database";
import type { HttpRequester } from "@mediarr/networking";
import { UrlListAdapter } from "./list-adapters.js";

const source = { name: "Fixture", url: "https://example.com/list" } as ListSourcesTable;
function adapter(body: unknown, contentType = "application/json") {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  const http: HttpRequester = {
    request: async () => ({
      statusCode: 200,
      url: source.url!,
      headers: { "content-type": contentType },
      body: Buffer.from(text),
      text: () => text,
      json: () => JSON.parse(text),
    }),
  };
  return new UrlListAdapter(http);
}
describe("list source validation", () => {
  it("keeps non-Latin titles distinct and deduplicates identical keys", async () => {
    const items = await adapter([
      { title: "映画" },
      { title: "漫画" },
      { title: "映画" },
    ]).fetchItems(source);
    expect(items).toHaveLength(2);
    expect(items[0]!.externalKey).not.toBe(items[1]!.externalKey);
  });
  it("refuses conflicting source identities and malformed items", async () => {
    await expect(
      adapter([
        { id: "one", title: "A" },
        { id: "one", title: "B" },
      ]).fetchItems(source)
    ).rejects.toThrow(/same item key/);
    await expect(adapter([null]).fetchItems(source)).rejects.toThrow(/must be an object/);
  });
  it("rejects login pages instead of importing their HTML as titles", async () => {
    await expect(
      adapter("<!doctype html><html>Login</html>", "text/html").fetchItems(source)
    ).rejects.toThrow(/web page/);
  });
  it("bounds unusually large lists before identity evaluation", async () => {
    await expect(
      adapter(Array.from({ length: 5001 }, (_, i) => ({ title: `Movie ${i}` }))).fetchItems(source)
    ).rejects.toThrow(/5,000/);
  });
});
