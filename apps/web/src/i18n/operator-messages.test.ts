import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  vi.stubGlobal("localStorage", { getItem: () => "nl" });
});
afterEach(() => vi.unstubAllGlobals());

async function catalog() {
  const messages = await import("./messages.js");
  await messages.loadUiCatalog();
  return messages;
}

describe("Dutch operator messages", { timeout: 60_000 }, () => {
  it("presents root-policy refusal codes as whole Dutch messages", async () => {
    await catalog();
    const { successMessage } = await import("@mediarr/contracts/success-messages");
    const { applicationDisplayMessage } = await import("./application-message.js");
    const conflict = successMessage("successMessage.videoRoot.OVERRIDE_CONFLICT");
    expect(applicationDisplayMessage(conflict.message, conflict.displayMessage)).toBe("De revisie van het itemhoofdmapbeleid is gewijzigd. Vernieuw en beoordeel het huidige slot opnieuw.");
    const pending = successMessage("successMessage.videoRoot.MOVE_PENDING");
    expect(applicationDisplayMessage(pending.message, pending.displayMessage)).toContain("hervat, herstel of annuleer");
  });
  it("renders list remedies and whole effect denials in Dutch while retaining operator and job text", async () => {
    await catalog();
    const { successMessage } = await import("@mediarr/contracts/success-messages");
    const { applicationDisplayMessage } = await import("./application-message.js");
    const operatorReason = 'My choice $& {apiValue0} "Provider"';
    const excluded = successMessage("successMessage.preview.block.tombstone.representation", { apiValue0: operatorReason });
    expect(applicationDisplayMessage(excluded.message, excluded.displayMessage)).toBe(`Herverwerving geblokkeerd door een verwijderingsmarkering (representatie): ${operatorReason}`);
    const remedy = successMessage("successMessage.preview.clearTombstone");
    expect(applicationDisplayMessage(remedy.message, remedy.displayMessage)).toBe("Hef de verwijderingsmarkering op als je dit terug in de bibliotheek wilt.");
    const job = "Provider $& {apiValue0}";
    const effect = successMessage("successMessage.effectAdmission.ACQUISITION.paused.acquire_paused", { apiValue0: job });
    const displayed = applicationDisplayMessage(effect.message, effect.displayMessage);
    expect(displayed).toBe(`verwerving ("${job}") geweigerd bij toelating in modus gepauzeerd: modus gepauzeerd — nieuwe verwerving onderdrukt`);
    expect(displayed).not.toContain("new acquisition suppressed");
    expect(effect.displayMessage?.params).toEqual({ apiValue0: job });
  });
  it("renders acquisition sources with Dutch application labels and verbatim provider diagnostics", async () => {
    await catalog();
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { successMessage } = await import("@mediarr/contracts/success-messages");
    const { AcquisitionSources } = await import("../components/AcquisitionSources.js");
    const client = new QueryClient();
    const name = successMessage("successMessage.source.indexers");
    const reason = successMessage("successMessage.list.noIndexer");
    const opaque = "Provider $& {apiValue0} — retry_after_120";
    client.setQueryData(["acquisition-sources"], { sources: [{ key: "indexers", kind: "indexed-release",
      displayName: name.message, displayNameMessage: name.displayMessage, available: false,
      reason: reason.message, reasonMessage: reason.displayMessage, resourceKinds: ["movie", "audiobook-edition"] },
    { key: "custom", kind: "ProviderKind", displayName: "ProviderName", available: false, reason: opaque, resourceKinds: ["VendorKind"] }] });
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(AcquisitionSources)));
    expect(html).toContain("Indexerzoeken");
    expect(html).toContain("geïndexeerde release");
    expect(html).toContain("film, luisterboekeditie");
    expect(html).toContain("geen ingeschakelde indexer");
    expect(html).toContain("Provider $&amp; {apiValue0} — retry_after_120");
    expect(html).toContain("ProviderKind");
    expect(html).toContain("VendorKind");
    expect(html).not.toContain("no enabled indexer");
    client.clear();
  });
  it("localizes desired denials and nested cutoff decisions while keeping authority tokens and opaque values untouched", async () => {
    await catalog();
    const { applicationDisplayMessage } = await import("./application-message.js");
    const { successMessage } = await import("@mediarr/contracts/success-messages");
    const { musicRenditionAcquisitionPublicReason } = await import("../lib/music-rendition-acquisition.js");
    const { audiobookBlockerLabel } = await import("./semantic-labels.js");
    const denial = successMessage("successMessage.desired.musicQueued");
    expect(musicRenditionAcquisitionPublicReason(denial.message, denial.displayMessage)).toBe("Een gewenste verwerving voor dit slot staat al in de wachtrij");
    expect(musicRenditionAcquisitionPublicReason("Root unavailable: /private", denial.displayMessage)).toBe("Download is niet beschikbaar voor dit slot.");
    const codec = "FLAC $& {apiValue0}";
    const nested = successMessage("successMessage.wish.noUpgrade.met.losslessCodec", { apiValue0: codec });
    expect(applicationDisplayMessage(nested.message, nested.displayMessage)).toBe(`Er is geen upgrade gewenst: Een huidige kopie voldoet aan de kwaliteitsgrens ${codec} (verliesloos).`);
    expect(audiobookBlockerLabel("job_history_ambiguous")).toBe("taakgeschiedenis dubbelzinnig");
    expect(audiobookBlockerLabel("provider_future_code")).toBe("provider_future_code");
    const custom = successMessage("successMessage.collection.excluded", { apiValue0: "My choice $& {apiValue0}" });
    expect(applicationDisplayMessage(custom.message, custom.displayMessage)).toBe("uitsluiting: My choice $& {apiValue0}");
  });
  it("renders whole Audio authority and cutoff messages without translating opaque codecs or diagnostics", async () => {
    await catalog();
    const { applicationDisplayMessage } = await import("./application-message.js");
    const { successMessage } = await import("@mediarr/contracts/success-messages");
    const denial = successMessage("successMessage.authority.audioAnalysisObserve");
    expect(applicationDisplayMessage(denial.message, denial.displayMessage)).toBe("Audioanalyse is uitgeschakeld in observatiemodus");
    const codec = "Codec $& {apiValue1}";
    const cutoff = successMessage("successMessage.cutoff.unmet.lossy.losslessCodec", { apiValue0: codec, apiValue1: "FLAC" });
    expect(applicationDisplayMessage(cutoff.message, cutoff.displayMessage)).toBe(`De huidige kopie is ${codec} (met verlies), onder de kwaliteitsgrens FLAC (verliesloos).`);
    expect(cutoff.message).toContain(codec);
    expect(applicationDisplayMessage("Unknown provider reason", { key: "successMessage.unknown" })).toBe("Unknown provider reason");
  });
  it("renders real Integrity projections in Dutch while keeping legacy diagnostics and review evidence verbatim", async () => {
    await catalog();
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { successMessage } = await import("@mediarr/contracts/success-messages");
    const { IntegrityRepairPlans } = await import("../components/IntegrityRepairPlans.js");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const actorId = "integrity-operator-fixture";
    client.setQueryData(["session"], {
      user: { id: actorId, username: "operator", role: "admin" }, features: { adult: false },
    });
    const scope = [actorId, false];
    const label = successMessage("successMessage.integrity.collision.label");
    const description = successMessage("successMessage.integrity.collision.description");
    client.setQueryData(["integrity-repair-classes", ...scope], { classes: [{ id: "case-fold-collision.review", label: label.message,
      labelMessage: label.displayMessage, description: description.message, descriptionMessage: description.displayMessage,
      effect: "review-item", listsFindings: true }] });
    client.setQueryData(["integrity-repair-findings", "case-fold-collision.review", ...scope], { findings: [] });
    const owner = "Provider $& {apiValue0}";
    const title = successMessage("successMessage.integrity.corruption.title", { apiValue0: owner });
    const step = successMessage("successMessage.integrity.corruption.step", { apiValue0: "library/Reader.flac", apiValue1: "30", apiValue2: owner });
    const data = { plans: [{ id: "plan", findingClass: "corruption.recycle", status: "completed", title: title.message,
      titleMessage: title.displayMessage, summary: { owner }, resourceRef: "movie:fixture", evidenceRevision: "a".repeat(64),
      createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z", reviewedAt: null,
      completedAt: "2026-11-01T00:00:00.000Z", jobId: null, jobActive: false, refusal: null,
      steps: [{ ordinal: 0, kind: "recycle-corrupt-file", description: step.message, descriptionMessage: step.displayMessage,
        preconditions: { freshFullDecodeCorruption: true }, status: "done", attempts: 1, result: null, error: null,
        startedAt: null, finishedAt: null }] },
      { id: "legacy", findingClass: "custom", status: "completed", title: "Legacy Provider $&{title}", createdAt: null,
        summary: {}, steps: [], jobActive: false, refusal: null }] };
    const before = structuredClone(data);
    client.setQueryData(["integrity-repair-plans", ...scope], data);
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(IntegrityRepairPlans)));
    expect(html).toContain("Conflict door hoofdletterongevoeligheid");
    expect(html).toContain("Beschadigd bestand van Provider $&amp; {apiValue0} naar de prullenbak verplaatsen");
    expect(html).toContain("Verplaats library/Reader.flac naar de prullenbak");
    expect(html).toContain("Legacy Provider $&amp;{title}");
    expect(html).not.toContain("Recycle library/Reader.flac");
    expect(data).toEqual(before);
    client.clear();
  });

  it("localizes authored errors on the explicit fresh reading-list fetch path", async () => {
    await catalog();
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
      code: "FORBIDDEN", message: "Authentication required", correlationId: "reading-list-fixture",
      displayMessage: { key: "apiMessage.authentication_required_0fcfb12dfa" },
    }), { status: 403, headers: { "content-type": "application/json" } })));
    const { readComicReadingListState } = await import("../lib/comic-reading-lists.js");
    await expect(readComicReadingListState("/comics/reading-lists/fixture/metadata"))
      .rejects.toThrow("Authenticatie vereist");
    expect(fetch).toHaveBeenCalledWith("/api/v1/comics/reading-lists/fixture/metadata", {
      credentials: "same-origin", cache: "no-store",
    });
  });

  it("keeps machine filter values and invalid-acknowledgement classification stable in Dutch", async () => {
    const { t } = await catalog();
    const { LIST_FILTERS, parseListSearch } = await import("../lib/library-list.js");
    const { CALENDAR_STATUSES } = await import("../lib/calendar.js");
    const { recoveryFailureMessage } = await import("../pages/AudiobookImportRecovery.js");
    expect(LIST_FILTERS).toContain("unmonitored");
    expect(CALENDAR_STATUSES).toContain("unmonitored");
    expect(parseListSearch({ filter: "unmonitored" }).filter).toBe("unmonitored");
    expect(recoveryFailureMessage(new Error("Opaque provider message", { cause: "AUDIOBOOK_IMPORT_ACK_INVALID" })))
      .toBe(t("audiobookImportRecovery.theServerReturnedAnInvalid"));
    expect(recoveryFailureMessage(new Error("invalid acknowledgement from an opaque provider")))
      .toBe(t("audiobookImportRecovery.metadataRecoveryDidNotComplete"));
  });

  it("resolves module labels after the catalog loads and preserves option identities", async () => {
    const { DASHBOARD_BLOCKS } = await import("../lib/dashboard-layout.js");
    const { REAPPLY_MODES } = await import("../lib/library-mass-edit.js");
    const { qualityLabels } = await import("../lib/music-rendition-slot.js");
    const { SHORTCUTS } = await import("../lib/shortcuts.js");
    expect(DASHBOARD_BLOCKS[0].label).toBe("Acquisition ledger");
    await catalog();
    expect(DASHBOARD_BLOCKS[0].label).toBe("Downloads");
    expect(REAPPLY_MODES()[0]).toEqual(["all", "Alle afleveringen"]);
    expect(qualityLabels.meets).toBe("Voldoet aan het doel");
    expect(SHORTCUTS.find((item) => item.keys === "g h")?.description).toBe("Ga naar Start");
  });

  it("translates access refusals and identity descriptions without rewriting narrator or provider data", async () => {
    const { t } = await catalog();
    const { audiobookEditionIdentityAccessMessage, describeAudiobookEditionIdentity } =
      await import("../lib/audiobook-edition-identity.js");
    expect(audiobookEditionIdentityAccessMessage({
      actorId: null, sessionReady: false, isAdmin: false, observeReady: false,
      observe: undefined, detailReady: false, metadataReady: false, routeEditionId: "edition",
      detail: null, metadata: null,
    })).toBe("Huidige accountrechten konden niet worden geverifieerd.");
    const narrator = "Provider $& {value0} · Reader";
    expect(describeAudiobookEditionIdentity({ narrators: [narrator], language: null, abridged: false }))
      .toBe(`Vertellers: ${narrator} / Taal: Onbekend / Verkorting: Onverkort`);
    expect(t("acquisitionSources.couldNotLoad", { message: narrator })).toContain(narrator);
  });

  it("keeps calendar-date evidence semantics independent of translated field labels", async () => {
    await catalog();
    const { compareMusicTags } = await import("../lib/music-track-files.js");
    const rows = compareMusicTags({ title: "Title", artist: "Artist", album: "Album", date: "2020", discNumber: 1, trackNumber: 1 }, {
      title: "Title", artist: null, albumArtist: null, album: "Album", date: "2020-04-07",
      discNumber: 1, trackNumber: 1, trackTotal: 1,
    }, "2020");
    expect(rows[4]).toMatchObject({ label: "Datum", status: "limited_precision" });
    expect(rows[5]).toMatchObject({ label: "Eerste releasedatum van het album", status: "limited_precision" });
  });

  it("renders aggregate capacity and an unavailable forecast rather than no-growth advice", async () => {
    await catalog();
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { StorageBudgetPanel } = await import("../components/StorageBudgetPanel.js");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(["session"], { user: { id: "actor", role: "admin", username: "operator" } });
    client.setQueryData(["storage", "budget"], { pools: [{ device: "shfs-fixture", capacityScope: "pooled", capacityReason: "shfs-placement-unknown", tier: null,
      roots: [{ id: "root", domain: "movie", path: "/synthetic/$&{root}" }], totalBytes: 1000, freeBytes: 500,
      reserveBytes: 100, growthBytesPerDay: 0, daysUntilReserve: null, state: "unknown" }], placement: [] });
    const html = renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(StorageBudgetPanel)));
    expect(html).toContain("Totale poolcapaciteit");
    expect(html).toContain("de capaciteit voor één bestand en de schijfplaatsing zijn onbekend");
    expect(html).toContain("Reserveprognose niet beschikbaar");
    expect(html).not.toContain("geen recente groei");
    expect(html).not.toContain("no recent growth");
    expect(html).toContain("/synthetic/$&amp;{root}");
    client.clear();
  });
});
