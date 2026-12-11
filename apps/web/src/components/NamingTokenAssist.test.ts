import { describe, expect, it } from "vitest";
import { insertToken, matchingTokens, tokenQueryAt } from "./NamingTokenAssist.js";

const tokens = [
  { name: "MovieTitle", description: "Movie title", example: "The Matrix" },
  { name: "Year", description: "Release year", example: "1999" },
  { name: "ImdbId", description: "IMDb id", example: "tt0133093" },
];

describe("naming token autocomplete", () => {
  it("finds the open token at the cursor only inside an unclosed brace", () => {
    expect(tokenQueryAt("{MovieTitle} ({Ye", 17)).toEqual({ start: 14, query: "Ye" });
    expect(tokenQueryAt("{MovieTitle} (", 14)).toBeNull();
    expect(tokenQueryAt("{Movie Title", 12)).toBeNull();
    expect(tokenQueryAt("{", 1)).toEqual({ start: 0, query: "" });
    // inside an existing token: no list, so Enter still submits the preview
    expect(tokenQueryAt("{MovieTitle} ({Year})", 4)).toBeNull();
    expect(tokenQueryAt("{Season:00}", 4)).toBeNull();
    // right before a pad the list opens, and completion keeps the pad
    expect(tokenQueryAt("{Sea:00}", 4)).toEqual({ start: 0, query: "Sea" });
  });

  it("completes the partial token, absorbing a closing brace after the cursor", () => {
    expect(insertToken("{MovieTitle} ({Ye)", { start: 14, end: 17 }, "Year")).toEqual({
      value: "{MovieTitle} ({Year})",
      cursor: 20,
    });
    expect(insertToken("{Mo}", { start: 0, end: 3 }, "MovieTitle")).toEqual({
      value: "{MovieTitle}",
      cursor: 12,
    });
    expect(insertToken("A - ", { start: 4, end: 4 }, "Year").value).toBe("A - {Year}");
    // completing keeps the pad and absorbs the rest of the token
    expect(insertToken("{Sea:00}", { start: 0, end: 4 }, "Season").value).toBe("{Season:00}");
    // inserting a chip before an existing brace never eats it
    expect(insertToken("{Year}", { start: 5, end: 5 }, "Quality", "insert").value).toBe(
      "{Year{Quality}}"
    );
  });

  it("ranks prefix matches first, then substring matches", () => {
    expect(matchingTokens(tokens, "i").map((t) => t.name)).toEqual(["ImdbId", "MovieTitle"]);
    expect(matchingTokens(tokens, "").map((t) => t.name)).toEqual(["ImdbId", "MovieTitle", "Year"]);
  });
});
