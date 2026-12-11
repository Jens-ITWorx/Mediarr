import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { ApiRequestError } from "../lib/api.js";
import { MusicAlbumRetag } from "./MusicAlbumRetag.js";
vi.mock("./WorkspaceDialog.js", () => ({ WorkspaceDialog: ({ children }: { children: ReactNode }) => createElement("section", null, children) }));
vi.mock("./DirtyFormActions.js", () => ({ DirtyFormActions: ({ children }: { children: ReactNode }) => children }));
const albumId = "11111111-2222-4333-8444-555555555555";
function render(observe: boolean, refused = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role: "admin" }, features: { adult: false } });
  qc.setQueryData(["operations-observe"], { observe }); qc.setQueryData(["ops-mode"], { semantics: { mode: "normal" } });
  const profile = { version: 1, fields: ["title", "trackNumber"], policy: "overwrite-managed", artwork: "preserve", replayGain: "preserve" };
  const profileKey = ["music-tagging-profile", "actor", false, "admin"];
  qc.setQueryData(profileKey, { profile, revision: "a".repeat(64), isDefault: true, writerFields: { mp3: ["title", "trackNumber"], flac: ["title", "trackNumber", "albumArtist"] } });
  qc.setQueryData(["music-retag", albumId, "actor", false, "admin"], { albumId, profile, profileRevision: "a".repeat(64), truncated: false, originalRetained: true, tracks: [{ editionId: albumId, trackId: albumId, fileId: albumId, discNumber: 1, trackNumber: 1, title: "Private track", fileName: "private-track.flac", mode: "tags", status: "ready", reason: null, expectedRevision: "a".repeat(64), token: "b".repeat(64), fieldsDigest: "c".repeat(64), fields: [], operation: null }] });
  if (refused) qc.getQueryCache().find({ queryKey: profileKey })!.setState({ status: "error", error: new ApiRequestError({ code: "INTERNAL", message: "Refused", correlationId: "fixture" }, 403) });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(MusicAlbumRetag, { albumId, albumTitle: "Private album", onClose() {} }))); } finally { qc.clear(); }
}
it("keeps the original preview visible in Observe while selection and tag/profile writes are disabled", () => {
  const html = render(true);
  expect(html).toContain("private-track.flac"); expect(html).toContain("Tag rewriting requires normal mode with Observe off");
  expect(html).toMatch(/<input[^>]*aria-label="Select private-track.flac"[^>]*disabled/);
  expect(html).toContain('<fieldset class="flex flex-wrap gap-x-4 gap-y-1 text-sm" disabled=""');
});
it("hides cached preview data after an explicit access refusal in the companion profile read", () => {
  const html = render(false, true);
  expect(html).not.toContain("private-track.flac"); expect(html).not.toContain("Private album"); expect(html).not.toContain("Select all ready");
});
