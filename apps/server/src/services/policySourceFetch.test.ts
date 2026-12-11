import { describe, expect, it } from "vitest";
import type { HttpRequester } from "@mediarr/networking";
import { fetchPolicyDocument } from "./policySourceFetch.js";

/** Master TODO 79 — fetching a configured TRaSH/policy source into a reviewable document. */
const format = (id: string) => ({
  trash_id: id,
  name: `Format ${id}`,
  specifications: [
    { name: "x265", implementation: "ReleaseTitleSpecification", fields: { value: "x265" } },
  ],
});

function http(files: Record<string, unknown>): HttpRequester {
  return {
    request: async (url) => {
      const value = files[String(url)];
      const text = value === undefined ? "" : JSON.stringify(value);
      return {
        statusCode: value === undefined ? 404 : 200,
        headers: {},
        body: Buffer.from(text),
        url: String(url),
        text: () => text,
        json: () => JSON.parse(text),
      };
    },
  };
}

describe("fetchPolicyDocument", () => {
  it("follows a same-origin index of TRaSH formats and digests the revision", async () => {
    const doc = await fetchPolicyDocument(
      http({
        "https://guides.example/cf/index.json": [
          "a.json",
          "b.json",
          "https://evil.example/c.json",
          "gone.json",
        ],
        "https://guides.example/cf/a.json": format("a"),
        "https://guides.example/cf/b.json": format("b"),
      }),
      "https://guides.example/cf/index.json"
    );
    expect(doc.trashFormats).toHaveLength(2);
    expect(doc.revision).toMatch(/^sha256:[0-9a-f]{16}$/);
    expect(doc.failed.map((entry) => entry.error)).toEqual([
      "outside the index's origin",
      "HTTP 404",
    ]);
  });

  it("accepts a document with its own revision, an array or a single format", async () => {
    const files = {
      "https://x.example/doc.json": { revision: "v7", trashFormats: [format("a")] },
      "https://x.example/list.json": [format("a"), format("b")],
      "https://x.example/one.json": format("z"),
      "https://x.example/empty.json": { hello: "world" },
    };
    expect((await fetchPolicyDocument(http(files), "https://x.example/doc.json")).revision).toBe(
      "v7"
    );
    expect(
      (await fetchPolicyDocument(http(files), "https://x.example/list.json")).trashFormats
    ).toHaveLength(2);
    expect(
      (await fetchPolicyDocument(http(files), "https://x.example/one.json")).trashFormats
    ).toHaveLength(1);
    await expect(fetchPolicyDocument(http(files), "https://x.example/empty.json")).rejects.toThrow(
      /no custom formats/
    );
    await expect(fetchPolicyDocument(http(files), "ftp://x.example/a")).rejects.toThrow(/http/);
  });
});
