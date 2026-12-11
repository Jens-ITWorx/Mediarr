import type { GamePlaytime } from "@mediarr/contracts/requests/game-playtime";

/**
 * OM102: call only after resolving the existing canonical game in its current read scope.
 * There is no verified HLTB machine contract or identity mapping here. IGDB's own completion
 * estimates are a different source and cannot establish HLTB provenance. This function performs
 * no network requests, searches, title matching or alias writes; the link opens the provider home.
 */
export function gamePlaytimeForCanonicalGame(gameId: string): GamePlaytime {
  return { gameId, provider: "howlongtobeat", state: "unavailable", reason: "native-contract-unverified",
    identityMapping: "unknown", mainStoryHours: null, completionistHours: null,
    link: { kind: "provider-home", url: "https://howlongtobeat.com/" } };
}
