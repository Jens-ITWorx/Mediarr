import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { ImportListRoutingFields } from "./ImportListRoutingFields.js";

function render(props: { domain?: string; targetRoot?: string; qualityProfileId?: string }) {
  const client = new QueryClient();
  client.setQueryData(["root-folders", "movie"], {
    rootFolders: [{ id: "kids", label: "Kids", path: "/media/kids" }],
  });
  client.setQueryData(["policy-profiles"], {
    profiles: [
      { id: "hd", name: "HD-1080p", archivedAt: null },
      { id: "old", name: "Old profile", archivedAt: "2026-01-01T00:00:00.000Z" },
    ],
  });
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ImportListRoutingFields, {
        domain: "movie",
        targetRoot: "",
        qualityProfileId: "",
        onChange: () => undefined,
        ...props,
      })
    )
  );
}

it("offers the registered folders and current profiles beside the default", () => {
  const html = render({});
  expect(html).toContain("Default folder");
  expect(html).toContain("Kids — /media/kids");
  expect(html).toContain("Default profile");
  expect(html).toContain("HD-1080p");
  expect(html).not.toContain("Old profile");
  expect(html).not.toContain("No longer available");
});

it("keeps a saved choice visible when it was archived or removed", () => {
  const html = render({ targetRoot: "removed", qualityProfileId: "old" });
  expect(html).toContain('<option value="removed" selected="">No longer available');
  expect(html).toContain("Old profile");
});

it("hides the folder for books", () => {
  const html = render({ domain: "book" });
  expect(html).not.toContain("list-target-folder");
  expect(html).toContain("list-quality-profile");
});
