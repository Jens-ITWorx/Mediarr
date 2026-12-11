import { afterEach, expect, it, vi } from "vitest";
import { successReason } from "@mediarr/contracts/success-messages";

afterEach(() => vi.unstubAllGlobals());

async function render(locale: "en" | "nl", answer: object, role = "admin") {
  vi.resetModules();
  vi.stubGlobal("localStorage", { getItem: () => locale });
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const { loadUiCatalog } = await import("../i18n/messages.js");
  await loadUiCatalog();
  const { TrackFingerprintCheck } = await import("./TrackFingerprintCheck.js");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  client.setQueryData(["session"], { user: { id: "fixture-actor", role } });
  client.setQueryData(["music", "track-fingerprint", "fixture-track"], answer);
  try {
    return renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(TrackFingerprintCheck, { trackId: "fixture-track" })
      )
    );
  } finally {
    client.clear();
  }
}

it.each([
  {
    key: "successMessage.fingerprint.keyNotConfigured",
    english: "AcoustID key not configured",
    dutch: "AcoustID-sleutel is niet geconfigureerd",
  },
  {
    key: "successMessage.fingerprint.nativeToolsMissing",
    english: "FFmpeg/ffprobe fingerprint tools are not installed",
    dutch: "FFmpeg/ffprobe-hulpmiddelen voor audiofingerprints zijn niet geïnstalleerd",
  },
] as const)(
  "renders authored fingerprint reason $key in English and Dutch",
  async ({ key, english, dutch }) => {
    const reason = successReason(key);
    expect(reason.reason).toBe(english);
    expect(await render("en", { verdict: "unavailable", ...reason })).toContain(english);
    const nl = await render("nl", { verdict: "unavailable", ...reason });
    expect(nl).toContain(dutch);
    expect(nl).not.toContain(english);
  }
);

it("keeps opaque diagnostics verbatim even when they resemble an authored reason", async () => {
  const raw = "Native diagnostic: klant {apiValue0} $& /private/track.flac";
  expect(await render("nl", { verdict: "unavailable", reason: raw })).toContain(
    "Native diagnostic: klant {apiValue0} $&amp; /private/track.flac"
  );
  const unmarked = await render("nl", {
    verdict: "unavailable",
    reason: "AcoustID key not configured",
  });
  expect(unmarked).toContain("AcoustID key not configured");
  expect(unmarked).not.toContain("AcoustID-sleutel");
});

it("retains raw fallback text for an unknown descriptor", async () => {
  expect(
    await render("nl", {
      verdict: "unavailable",
      reason: "Unrecognized native tool failure",
      reasonMessage: { key: "successMessage.fingerprint.future" },
    })
  ).toContain("Unrecognized native tool failure");
});

it("keeps the fingerprint action and cached result hidden from non-admins", async () => {
  expect(await render("nl", { verdict: "match" }, "user")).toBe("");
});
