import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { englishCatalog } from "../i18n/messages.js";
import { nl } from "../i18n/nl.js";

const source = (name: string) => readFileSync(new URL(`./${name}`, import.meta.url), "utf8");

describe("creator channel field", () => {
  it("takes its example text from the catalogs, not from English in the page", () => {
    for (const page of ["CreatorMediaPage.tsx", "CreatorsLibraryPage.tsx"]) {
      expect(source(page)).not.toContain("@creator or @creator");
      expect(source(page)).toContain('t("creators.channelPlaceholder")');
    }
    expect(nl["creators.channelPlaceholder"]).not.toContain(" or ");
    expect(englishCatalog["creators.channelPlaceholder"]).toContain("@creator");
  });
});
