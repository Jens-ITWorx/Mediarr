import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReleaseActionHistory } from "./ReleaseActionHistory.js";

function render(state: "error" | "empty" | "pending") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  const queryKey = ["recovery-history", "release-fixture", "movie:42"];
  if (state === "empty") client.setQueryData(queryKey, { entries: [] });
  if (state === "error") {
    client
      .getQueryCache()
      .build(client, { queryKey })
      .setState({
        status: "error",
        fetchStatus: "idle",
        error: new Error("Temporarily unavailable"),
      });
  }
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client },
      createElement(ReleaseActionHistory, {
        fingerprint: "release-fixture",
        resourceRef: "movie:42",
      })
    )
  );
}

describe("ReleaseActionHistory", () => {
  it("offers a local retry after a load failure without reporting an empty history", () => {
    const html = render("error");
    expect(html).toContain("The history could not be loaded.");
    expect(html).toContain('role="alert"');
    expect(html).toContain(">Retry</button>");
    expect(html).not.toContain("Nothing recorded yet");
  });

  it("keeps a confirmed empty history separate from a failure", () => {
    const html = render("empty");
    expect(html).toContain("Nothing recorded yet");
    expect(html).not.toContain(">Retry</button>");
  });
});
