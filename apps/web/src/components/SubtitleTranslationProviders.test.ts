import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { SubtitleTranslationProviders } from "./SubtitleTranslationProviders.js";

function client(role = "admin", observe = false) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  queryClient.setQueryData(["session"], { user: { id: "fixture", role } });
  queryClient.setQueryData(["operations-observe"], { observe });
  queryClient.setQueryData(["subtitle-translation-providers"], {
    providers: [
      {
        id: "fixture-provider",
        name: "Fixture LibreTranslate",
        kind: "libretranslate",
        enabled: true,
        priority: 12,
        settings: { baseUrl: "https://translate.example.test/api", apiKey: "•••" },
        credentialPresent: true,
        health: {
          ok: true,
          checkedAt: "2026-09-13T12:00:00.000Z",
          detail: "Connected and translated a minimal probe from en to nl.",
          languages: 2,
        },
        lastHealthAt: "2026-09-13T12:00:00.000Z",
        lastSuccessAt: "2026-09-13T12:00:00.000Z",
        lastFailureAt: null,
        lastError: null,
        consecutiveFailures: 0,
        createdAt: "2026-09-13T12:00:00.000Z",
        updatedAt: "2026-09-13T12:00:00.000Z",
      },
    ],
  });
  return queryClient;
}

function render(queryClient: QueryClient) {
  return renderToStaticMarkup(
    createElement(
      QueryClientProvider,
      { client: queryClient },
      createElement(SubtitleTranslationProviders)
    )
  );
}

describe("subtitle translation provider operator surface", () => {
  it("shows the configured endpoint and health without exposing its API key", () => {
    const html = render(client());
    expect(html).toContain("Fixture LibreTranslate");
    expect(html).toContain("https://translate.example.test/api");
    expect(html).toContain("Connected");
    expect(html).toContain("API key set");
    expect(html).not.toContain("provider-secret");
    expect(html).not.toContain('value="•••"');
  });

  it("keeps endpoint mutations visibly unavailable in Observe and for ordinary users", () => {
    const observeHtml = render(client("admin", true));
    expect(observeHtml).toContain("Observe allows provider status inspection");
    expect(observeHtml).toMatch(/<fieldset disabled/);

    const userHtml = render(client("user"));
    expect(userHtml).toContain("Observe allows provider status inspection");
    expect(userHtml).toMatch(/<fieldset disabled/);
  });
});
