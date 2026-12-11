import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { MonitorEngine } from "@mediarr/monitoring";
import { PodcastRepository, parsePodcastFeed } from "@mediarr/podcasts";
import type { HttpRequester } from "@mediarr/networking";
import { acceptWebSubPush, sweepWebSub, verifyWebSubIntent, websubTopic } from "./websub.js";

/** Master TODO 21 — WebSub push only nudges polling; nothing pushed is trusted. */
const CHANNEL = "UCabcdefghijklmnopqrstuv";

function fakeHub() {
  const calls: Record<string, string>[] = [];
  const http: HttpRequester = {
    request: async (_url, options) => {
      calls.push(Object.fromEntries(new URLSearchParams(String(options?.body ?? ""))));
      return {
        statusCode: 202,
        headers: {},
        body: Buffer.alloc(0),
        url: "",
        text: () => "",
        json: () => null,
      };
    },
  };
  return { http, calls };
}

describe("websubTopic", () => {
  it("only maps channel-id locators of YouTube channel sources", () => {
    expect(
      websubTopic({
        kind: "youtube-channel",
        locator: `https://www.youtube.com/channel/${CHANNEL}`,
      })
    ).toBe(`https://www.youtube.com/xml/feeds/videos.xml?channel_id=${CHANNEL}`);
    expect(
      websubTopic({ kind: "youtube-channel", locator: "https://www.youtube.com/@handle" })
    ).toBeNull();
    expect(websubTopic({ kind: "podcast", locator: "https://example.com/feed" })).toBeNull();
  });
});

for (const dialect of await testDialects()) {
  describe(`websub [${dialect.name}]`, () => {
    it("subscribes with a public URL, verifies the intent and nudges on a signed push", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const engine = new MonitorEngine(db);
        const sourceId = await engine.createSource({
          kind: "youtube-channel",
          provider: "creator-extractor",
          locator: `https://www.youtube.com/channel/${CHANNEL}`,
          label: "Channel",
          mode: "auto_future",
        });
        const later = new Date(Date.now() + 3_600_000).toISOString();
        await db
          .updateTable("monitorable_sources")
          .set({ next_check_at: later })
          .where("id", "=", sourceId)
          .execute();

        const hub = fakeHub();
        // no public URL: nothing is sent
        expect((await sweepWebSub({ db, http: hub.http, publicUrl: null })).enabled).toBe(false);
        expect(hub.calls).toHaveLength(0);

        const report = await sweepWebSub({
          db,
          http: hub.http,
          publicUrl: "https://media.example",
        });
        expect(report).toMatchObject({ enabled: true, subscribed: 1, failed: 0 });
        const call = hub.calls[0]!;
        expect(call["hub.mode"]).toBe("subscribe");
        expect(call["hub.topic"]).toContain(CHANNEL);
        const id = call["hub.callback"]!.split("/webhooks/websub/")[1]!;
        const secret = call["hub.secret"]!;

        // a pending request is not re-sent within the hour
        await sweepWebSub({ db, http: hub.http, publicUrl: "https://media.example" });
        expect(hub.calls).toHaveLength(1);

        // verification: wrong topic refused, right topic echoes the challenge and activates
        expect(
          await verifyWebSubIntent(db, id, {
            "hub.mode": "subscribe",
            "hub.topic": "https://evil.example/feed",
            "hub.challenge": "c1",
          })
        ).toBeNull();
        expect(
          await verifyWebSubIntent(db, id, {
            "hub.mode": "subscribe",
            "hub.topic": call["hub.topic"],
            "hub.challenge": "c2",
            "hub.lease_seconds": "432000",
          })
        ).toBe("c2");
        // an unsubscribe for a subscription Mediarr still holds is refused
        expect(
          await verifyWebSubIntent(db, id, {
            "hub.mode": "unsubscribe",
            "hub.topic": call["hub.topic"],
            "hub.challenge": "c3",
          })
        ).toBeNull();

        const body = Buffer.from("<feed><entry><yt:videoId>x</yt:videoId></entry></feed>");
        const sign = (key: string) => `sha1=${createHmac("sha1", key).update(body).digest("hex")}`;
        expect(await acceptWebSubPush(db, id, sign("wrong"), body)).toBeNull();
        expect(await acceptWebSubPush(db, id, undefined, body)).toBeNull();
        expect(await acceptWebSubPush(db, id, sign(secret), body)).toBe(sourceId);

        expect(await engine.nudge(sourceId)).toBe(true);
        const due = await db
          .selectFrom("monitorable_sources")
          .select("next_check_at")
          .where("id", "=", sourceId)
          .executeTakeFirstOrThrow();
        expect(due.next_check_at <= new Date().toISOString()).toBe(true);
        // a source already due (or inside a 5-minute claim lease) is left alone
        expect(await engine.nudge(sourceId)).toBe(false);

        // pausing the source unsubscribes it on the next sweep
        await engine.setPaused(sourceId, true);
        const after = await sweepWebSub({ db, http: hub.http, publicUrl: "https://media.example" });
        expect(after.unsubscribed).toBe(1);
        expect(hub.calls.at(-1)?.["hub.mode"]).toBe("unsubscribe");
        expect(
          await verifyWebSubIntent(db, id, {
            "hub.mode": "unsubscribe",
            "hub.topic": call["hub.topic"],
            "hub.challenge": "c4",
          })
        ).toBe("c4");
      } finally {
        await ctx.cleanup();
      }
    });

    it("subscribes a podcast feed at the hub it advertises, with its self URL as topic", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const repo = new PodcastRepository(db);
        const feed = parsePodcastFeed(
          `<?xml version="1.0"?><rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom"><channel><title>Cast</title>` +
            `<atom:link rel="hub" href="https://pubsubhubbub.example/"/><atom:link rel="self" href="https://cast.example/feed.xml"/>` +
            `</channel></rss>`
        );
        expect(feed.show.extras.websub).toEqual({
          hub: "https://pubsubhubbub.example/",
          self: "https://cast.example/feed.xml",
        });
        const showId = await repo.createShow({
          feedUrl: "https://cast.example/feed.xml",
          meta: feed.show,
        });
        await new MonitorEngine(db).createSource({
          kind: "podcast",
          provider: "podcast-feed",
          locator: "https://cast.example/feed.xml",
          label: "Cast",
          identityRef: showId,
          mode: "auto_future",
        });
        const urls: string[] = [];
        const hub = fakeHub();
        const http: HttpRequester = {
          request: async (url, options) => {
            urls.push(String(url));
            return hub.http.request(url, options);
          },
        };
        const report = await sweepWebSub({ db, http, publicUrl: "https://media.example" });
        expect(report.subscribed).toBe(1);
        expect(urls).toEqual(["https://pubsubhubbub.example/"]);
        expect(hub.calls[0]!["hub.topic"]).toBe("https://cast.example/feed.xml");
        // a feed without a hub is never subscribed
        const plain = parsePodcastFeed(
          `<?xml version="1.0"?><rss version="2.0"><channel><title>Plain</title></channel></rss>`
        );
        expect(plain.show.extras.websub ?? null).toBeNull();
      } finally {
        await ctx.cleanup();
      }
    });
  });
}
