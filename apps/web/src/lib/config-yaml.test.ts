import { describe, expect, it } from "vitest";
import { looksLikeConfigYaml, toReadableYaml, yamlLineDiff } from "./config-yaml.js";

describe("FE085 readable configuration export", () => {
  it("writes sorted, quoted-where-needed YAML and keeps secret references", () => {
    const yaml = toReadableYaml(
      {
        version: 1,
        naming: { movieFormat: "{Movie Title} ({Release Year})", enabled: true },
        indexers: [{ name: "My Indexer", apiKey: { $secretRef: "indexer:My Indexer:apiKey" }, tags: [] }],
        empty: {},
      },
      "Mediarr configuration\nno secrets"
    );
    expect(yaml).toBe(
      [
        "# Mediarr configuration",
        "# no secrets",
        "empty: {}",
        "indexers:",
        "  - apiKey:",
        '      "$secretRef": "indexer:My Indexer:apiKey"',
        '    name: My Indexer',
        "    tags: []",
        "naming:",
        "  enabled: true",
        '  movieFormat: "{Movie Title} ({Release Year})"',
        "version: 1",
        "",
      ].join("\n")
    );
  });

  it("quotes values YAML would misread", () => {
    expect(toReadableYaml({ a: "true", b: "12", c: "", d: "x: y" })).toBe('a: "true"\nb: "12"\nc: ""\nd: "x: y"\n');
  });

  it("compares two exports line by line, ignoring comments", () => {
    const before = "# old\nnaming:\n  enabled: true\nversion: 1\n";
    const after = "# new\nnaming:\n  enabled: false\nversion: 1\n";
    expect(yamlLineDiff(before, after)).toEqual({ added: ["  enabled: false"], removed: ["  enabled: true"], unchanged: 2 });
    expect(yamlLineDiff(after, after)).toEqual({ added: [], removed: [], unchanged: 3 });
  });

  it("recognizes our YAML and refuses JSON", () => {
    expect(looksLikeConfigYaml("# Mediarr\nversion: 1\n")).toBe(true);
    expect(looksLikeConfigYaml('{"version":1}')).toBe(false);
  });
});
