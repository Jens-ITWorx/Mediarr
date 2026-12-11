import path from "node:path";
import os from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { PeriodicalRepository, parsePeriodicalFeed } from "@mediarr/periodicals";
import { SafeHttpClient, type HttpRequester, type SafeResponse } from "@mediarr/networking";
import { loadConfig } from "@mediarr/config";
import { createRuntime } from "./runtime.js";
import { buildApp } from "../app.js";
import { readNewsletterIssue } from "./newsletterReader.js";
const xml = `<rss><channel><title>Letters</title><item><guid>exact-issue</guid><title>First letter</title><description><![CDATA[<h2>Welcome</h2><p>First paragraph. <a href="/story">Read more</a></p><img src="https://images.example/photo.jpg" alt="News"><script>never()</script>]]></description></item></channel></rss>`;
let ctx: TestDbContext | undefined, dir: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx?.cleanup();
  ctx = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});
function response(body: string): SafeResponse {
  return {
    statusCode: 200,
    headers: { "content-type": "application/rss+xml" },
    body: Buffer.from(body),
    url: "https://letters.example/feed?token=private",
    text: () => body,
    json: () => {
      throw new Error();
    },
  };
}
async function fixture() {
  ctx = await createSqliteTestDb();
  const db = ctx.handle.db,
    repo = new PeriodicalRepository(db),
    feed = parsePeriodicalFeed(xml);
  const publicationId = await repo.createPublication({
      feedUrl: "https://letters.example/feed?token=private",
      meta: feed.meta,
      monitored: true,
    }),
    issueId = await repo.upsertIssue(publicationId, feed.items[0]!);
  const request = vi.fn<HttpRequester["request"]>(async () => response(xml));
  return { db, repo, publicationId, issueId, http: { request }, request };
}
it("reads only the subscribed feed's exact GUID, produces same-origin images, and changes no durable records or downloaded bytes", async () => {
  const f = await fixture(),
    before = await f.repo.getIssue(f.issueId),
    result = await readNewsletterIssue(f.db, f.publicationId, f.issueId, f.http);
  expect(result).toMatchObject({
    status: "ready",
    source: "rss-description",
    title: "First letter",
  });
  expect(result.blocks).toContainEqual({
    kind: "image",
    src: expect.stringMatching(/^\/api\/v1\/artwork\/search\//),
    alt: "News",
  });
  expect(JSON.stringify(result)).not.toMatch(/images.example|token=private|never\(\)/);
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(f.request.mock.calls[0]?.[0]).toBe("https://letters.example/feed?token=private");
  expect(await f.repo.getIssue(f.issueId)).toEqual(before);
  expect(await f.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
  f.request.mockResolvedValueOnce(
    response(
      xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>/, '<![CDATA[<img src="http://images.example/a.jpg">]]>')
    )
  );
  expect(await readNewsletterIssue(f.db, f.publicationId, f.issueId, f.http)).toMatchObject({
    status: "unavailable",
    reasonCode: "content-unavailable",
    blocks: [],
    imagesOmitted: 1,
  });
  f.request.mockResolvedValueOnce(response(xml.replace("exact-issue", "different-guid")));
  expect(await readNewsletterIssue(f.db, f.publicationId, f.issueId, f.http)).toMatchObject({
    status: "unavailable",
    reasonCode: "issue-not-in-current-feed",
    blocks: [],
  });
  f.request.mockResolvedValueOnce(
    response(
      xml.replace(
        "</channel>",
        xml.slice(xml.indexOf("<item>"), xml.indexOf("</item>") + 7) + "</channel>"
      )
    )
  );
  expect((await readNewsletterIssue(f.db, f.publicationId, f.issueId, f.http)).reasonCode).toBe(
    "ambiguous-feed-issue"
  );
});
it("refuses current feed/issue changes and cancellation during a bounded read, with safe parser diagnostics", async () => {
  const f = await fixture();
  f.request.mockImplementationOnce(async () => {
    await f.db
      .updateTable("periodical_publications")
      .set({ feed_url: "https://new.example/feed" })
      .where("identity_id", "=", f.publicationId)
      .execute();
    return response(xml);
  });
  await expect(readNewsletterIssue(f.db, f.publicationId, f.issueId, f.http)).rejects.toThrow(
    /changed/
  );
  const controller = new AbortController();
  f.request.mockImplementationOnce(async () => {
    controller.abort();
    return response(xml);
  });
  await expect(
    readNewsletterIssue(f.db, f.publicationId, f.issueId, f.http, controller.signal)
  ).rejects.toThrow();
  f.request.mockResolvedValueOnce(response("<html>secret login page</html>"));
  expect(await readNewsletterIssue(f.db, f.publicationId, f.issueId, f.http)).toMatchObject({
    status: "unavailable",
    reasonCode: "unsupported-feed",
    blocks: [],
  });
});
it("serves actual API explicit reader under Observe without mutations and refuses a revoked actor after the provider response", async () => {
  const f = await fixture();
  dir = await mkdtemp(path.join(os.tmpdir(), "mediarr-newsletter-"));
  const config = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_LOG_LEVEL: "error",
      MEDIARR_DATA_DIR: dir,
    }),
    runtime = createRuntime(f.db, { dataDir: dir, appConfig: config });
  const request = vi.spyOn(SafeHttpClient.prototype, "request").mockImplementation(f.request);
  const app = await buildApp({ config, dbHandle: ctx!.handle, runtime });
  try {
    await app.ready();
    const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "disposable-newsletter-password" },
      }),
      headers = {
        cookie: `mediarr_session=${setup.cookies.find((cookie) => cookie.name === "mediarr_session")!.value}`,
      },
      url = `/api/v1/periodicals/${f.publicationId}/issues/${f.issueId}/read`;
    await runtime.mode.setObserve(true);
    const read = await app.inject({ method: "POST", url, headers, payload: {} });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json().status).toBe("ready");
    expect(read.headers["cache-control"]).toContain("no-store");
    expect(await f.db.selectFrom("jobs").selectAll().execute()).toEqual([]);
    expect((await f.repo.getIssue(f.issueId))?.fileAssetId).toBeNull();
    expect(
      (
        await app.inject({
          method: "POST",
          url,
          headers,
          payload: { url: "https://evil.invalid/" },
        })
      ).statusCode
    ).toBe(400);
    expect((await app.inject({ url, headers })).statusCode).toBe(404);
    request.mockImplementationOnce(async () => {
      await f.db.updateTable("users").set({ disabled_at: nowIso() }).execute();
      return response(xml);
    });
    expect((await app.inject({ method: "POST", url, headers, payload: {} })).statusCode).toBe(403);
  } finally {
    await app.close();
  }
});
