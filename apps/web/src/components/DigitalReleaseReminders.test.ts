import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { DigitalReleaseReminders } from "./DigitalReleaseReminders.js";
function render(role: string) { const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } }); qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } }); qc.setQueryData(["operations-observe"], { observe: true }); try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(DigitalReleaseReminders, { disabled: true, disabledReason: "Read-only configuration" }))); } finally { qc.clear(); } }
it("keeps household configuration admin-only and never treats unknown initial status as enabled", () => { expect(render("user")).toBe(""); const html = render("admin"); expect(html).toContain("Off by default"); expect(html).toContain("never starts a search, download or provider refresh"); expect(html).not.toContain(">Save</button>"); expect(html).not.toContain('checked=""'); });
it("explains regional evidence, shared routing and the absence of a delivery or release-absence claim", () => { const html = render("admin"); expect(html).toContain("without a worldwide fallback"); expect(html).toContain("does not prove that no indexer release exists"); expect(html).toContain("quiet hours, mutes and routing rules"); expect(html).toContain("Saving is not a live delivery test"); });
