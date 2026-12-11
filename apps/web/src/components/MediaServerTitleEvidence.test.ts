import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { MediaServerTitleEvidence, safeTitleServerHref, TitleServerEvidenceResult } from "./MediaServerTitleEvidence.js";

const href = "https://media.example/web/index.html#/details?id=42&serverId=server-1";
const evidence = { status: "present" as const, reason: "exact" as const, checkedAt: "2026-11-16T01:00:00Z", matchedFiles: 2, totalFiles: 2, href };
it("shows exact per-title counts and an explicit external provider link, while unknown and series never inherit it", () => {
  const view = (value = evidence, kind: "movie" | "series" = "movie") => renderToStaticMarkup(createElement(TitleServerEvidenceResult, { evidence: value, kind, serverName: "Jellyfin" }));
  expect(view()).toContain("Present on server");
  expect(view()).toContain("2 of 2");
  expect(view()).toContain('rel="noopener noreferrer"');
  expect(view()).toContain('target="_blank"');
  expect(view(evidence, "series")).not.toContain('href=');
  const unknown = renderToStaticMarkup(createElement(TitleServerEvidenceResult, { evidence: { ...evidence, status: "unknown", reason: "not-matched", matchedFiles: 1 }, kind: "movie", serverName: "Jellyfin" }));
  expect(unknown).toContain("Unknown");
  expect(unknown).toContain("1 of 2");
  expect(unknown).toContain("not proof");
  expect(unknown).not.toContain('href=');
});
it("does not expose a cached admin panel after a role or session read refusal", () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["session"], { user: { id: "actor", role: "user" }, features: { adult: false } });
  client.setQueryData(["title-media-servers", "actor", false, "admin"], { integrations: [{ id: "server", kind: "jellyfin", enabled: true, name: "Private admin server" }] });
  const view = () => renderToStaticMarkup(createElement(QueryClientProvider, { client }, createElement(MediaServerTitleEvidence, { kind: "movie", id: "movie" })));
  try {
    expect(view()).toBe("");
    client.setQueryData(["session"], { user: { id: "actor", role: "admin" }, features: { adult: false } });
    client.getQueryCache().find({ queryKey: ["session"] })!.setState({ status: "error", error: new Error("refused") });
    expect(view()).toBe("");
  } finally { client.clear(); }
});
it("rejects browser navigation with token parameters, URL credentials or unsupported link forms", () => {
  expect(safeTitleServerHref(href)).toBe(href);
  for (const value of ["javascript:alert(1)", "https://user:token@media.example/web/index.html#!/details?id=42&serverId=server", `${href}&api_key=secret`, `https://media.example/?api_key=secret#!/details?id=42&serverId=server`, "https://evil.example/desktop/#!/server/1/details?key=%2Flibrary%2Fmetadata%2F42"]) expect(safeTitleServerHref(value)).toBeNull();
});
