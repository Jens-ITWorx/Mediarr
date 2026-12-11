import { expect, it } from "vitest";
import { compileEpisodeOrder, type CanonicalOrderEpisode, type ProviderEpisodeOrder } from "./episode-order.js";
const catalog: CanonicalOrderEpisode[] = [
  { id: "canonical-a", season: 1, episode: 1, absolute: null, providerEpisodeId: "101", ambiguousAlias: false },
  { id: "canonical-b", season: 1, episode: 2, absolute: null, providerEpisodeId: "102", ambiguousAlias: false },
];
const order: ProviderEpisodeOrder = { id: "dvd-fixture", name: "DVD order", type: 3, episodeCount: 2, groupCount: 1,
  groups: [{ id: "disc-1", name: "Season 1", order: 1, episodes: [{ id: "102", order: 0, season: 1, episode: 2 }, { id: "101", order: 1, season: 1, episode: 1 }] }] };
it("renumbers provider IDs independently of immutable canonical identities and attachments", () => {
  const result = compileEpisodeOrder(catalog, order);
  expect(result.reasons).toEqual([]);
  expect(result.members).toEqual([
    { episodeId: "canonical-b", providerEpisodeId: "102", canonicalSeason: 1, canonicalEpisode: 2, season: 1, episode: 1, absolute: null },
    { episodeId: "canonical-a", providerEpisodeId: "101", canonicalSeason: 1, canonicalEpisode: 1, season: 1, episode: 2, absolute: null },
  ]);
  expect(catalog[0]!.episode).toBe(1);
  expect(compileEpisodeOrder(catalog, { ...order, type: 2 }).members[0]).toMatchObject({ episodeId: "canonical-b", season: null, absolute: 1 });
});
it("requires review for cut/duplicate episodes, missing identities and ambiguous absolute group flattening", () => {
  const duplicate = { ...order, groups: [{ ...order.groups[0]!, episodes: [order.groups[0]!.episodes[0]!, order.groups[0]!.episodes[0]!] }] };
  expect(compileEpisodeOrder(catalog, duplicate).reasons).toContain("duplicate-or-invalid-provider-identity");
  expect(compileEpisodeOrder([{ ...catalog[0]!, providerEpisodeId: null }, catalog[1]!], order).reasons).toContain("unmapped-canonical-episodes");
  expect(compileEpisodeOrder(catalog, { ...order, type: 2, groupCount: 2, groups: [order.groups[0]!, { ...order.groups[0]!, id: "second", order: 2 }] }).reasons).toContain("ambiguous-absolute-groups");
  expect(compileEpisodeOrder([{ ...catalog[0]!, episode: 3 }, catalog[1]!], order).reasons).toContain("canonical-provider-coordinate-drift");
});
