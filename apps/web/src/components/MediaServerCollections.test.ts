import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MediaServerCollectionReview } from "./MediaServerCollections.js";
it("renders held unknown native counts without substituting zero or exposing a publish token", () => {
  const html = renderToStaticMarkup(
    createElement(MediaServerCollectionReview, {
      value: {
        status: "held",
        expiresAt: null,
        ruleId: "11111111-1111-4111-8111-111111111111",
        source: { sourceKind: "tag", sourceId: "1", domain: "movie", libraryId: "movies" },
        sourceTitle: "A tag",
        title: "Managed",
        autoEnabled: false,
        action: "update",
        reasonCodes: ["native-member-limit-or-unavailable"],
        memberCount: 2,
        currentMemberCount: null,
        additions: null,
        removals: null,
        members: [],
      },
    })
  );
  expect(html).toContain("Current: Unknown");
  expect(html).toContain("Add: Unknown");
  expect(html).toContain("Remove: Unknown");
  expect(html).toContain("Publication is held");
  expect(html).not.toContain("Current: 0");
  expect(html).not.toContain("<button");
});
