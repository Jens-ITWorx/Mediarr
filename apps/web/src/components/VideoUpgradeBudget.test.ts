import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { VideoUpgradeBudget } from "./VideoUpgradeBudget.js";
import { VideoUpgradeBudgetHold } from "./VideoUpgradeBudgetHold.js";

function render(role = "admin", refused = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } });
  qc.setQueryData(["operations-observe"], { observe: true });
  const start = new Date(); start.setUTCHours(0, 0, 0, 0); start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
  const key = ["video-upgrade-budget", "actor", false, "admin"];
  qc.setQueryData(key, { enabled: true, valid: true, weeklyLimitBytes: 20 * 1024 ** 3, weekStart: start.toISOString(), resetsAt: new Date(start.getTime() + 7 * 86400_000).toISOString(), timeZone: "UTC", accounting: "payload-byte-admission", coverage: "admissions-since-enabled", accountingStartedAt: start.toISOString(), chargedBytes: 0, reservedBytes: 0, recordedDownloadedBytes: 0, remainingBytes: 20 * 1024 ** 3, legacyActiveUnaccounted: false, exhausted: false, revision: "a".repeat(64) });
  if (refused) qc.getQueryCache().find({ queryKey: key })!.setState({ status: "error", error: new Error("refused") });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(VideoUpgradeBudget))); } finally { qc.clear(); }
}
it("shows scoped admission counters and keeps writes fail-closed under Observe or a refused read", () => {
  const html = render();
  expect(html).toContain("not a hard network traffic cap");
  expect(html).toContain("Recorded payload progress, lower bound");
  expect(html).toContain('value="20"');
  expect(html).toContain('<fieldset disabled=""');
  expect(render("admin", true)).not.toContain('value="20"');
  expect(render("user")).toBe("");
});
it("renders only supported server-owned hold reasons without promising an automatic retry", () => {
  const html = renderToStaticMarkup(createElement(VideoUpgradeBudgetHold, { value: { reason: "weekly-limit", resetsAt: "2026-11-23T00:00:00.000Z" } }));
  expect(html).toContain("Upgrade held by the weekly admission budget");
  expect(html).toContain("current policy");
  expect(renderToStaticMarkup(createElement(VideoUpgradeBudgetHold, { value: { reason: "guess", resetsAt: "bad" } }))).toBe("");
});
