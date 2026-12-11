import { describe, expect, it } from "vitest";
import { unregisteredFolderCount } from "./routes/workbench.js";

describe("OM017 unregistered folders per domain", () => {
  it("counts distinct folders per root among available findings of one domain", () => {
    const rows = [
      { status: "available", domain: "music", rootId: "library:music", relativePath: "A/Album/01.flac" },
      { status: "available", domain: "music", rootId: "library:music", relativePath: "A/Album/02.flac" },
      { status: "available", domain: "music", rootId: "library:music", relativePath: "B\\Other\\01.flac" },
      { status: "available", domain: "music", rootId: "library:music2", relativePath: "A/Album/01.flac" },
      { status: "registered", domain: "music", rootId: "library:music", relativePath: "C/x.flac" },
      { status: "available", domain: "book", rootId: "library:books", relativePath: "D/y.epub" },
      { status: "available", domain: "music", rootId: "library:music", relativePath: null },
    ];
    expect(unregisteredFolderCount(rows, "music")).toEqual({ folders: 3, files: 4 });
    expect(unregisteredFolderCount(rows, "movie")).toEqual({ folders: 0, files: 0 });
  });
});
