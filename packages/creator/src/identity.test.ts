import { describe, expect, it } from "vitest";
import {
  aliasesForResolved,
  isGenericItemOf,
  resolveGenericSourceUrl,
  resolveYouTubeUrl,
} from "./identity.js";

describe("resolveYouTubeUrl — stable provider ids, handles are aliases", () => {
  it("rejects lookalike hosts and credential-bearing URLs", () => {
    expect(resolveYouTubeUrl("https://notyoutube.com/channel/UCfake").type).toBe("unknown");
    expect(resolveYouTubeUrl("https://username:password@youtube.com/watch?v=abc").type).toBe(
      "unknown"
    );
    expect(resolveYouTubeUrl("https://username:password@youtu.be/abc").type).toBe("unknown");
    expect(resolveYouTubeUrl("https://m.youtube.com/watch?v=abc").type).toBe("video");
  });
  it("resolves video URLs to a video id (watch, youtu.be, shorts)", () => {
    expect(resolveYouTubeUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toMatchObject({
      type: "video",
      videoId: "dQw4w9WgXcQ",
    });
    expect(resolveYouTubeUrl("https://youtu.be/dQw4w9WgXcQ")).toMatchObject({
      type: "video",
      videoId: "dQw4w9WgXcQ",
    });
    expect(resolveYouTubeUrl("https://youtube.com/shorts/abc123")).toMatchObject({
      type: "video",
      videoId: "abc123",
    });
  });

  it("resolves a channel id, and a handle/vanity URL to a handle (NOT canonical identity)", () => {
    expect(
      resolveYouTubeUrl("https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv")
    ).toMatchObject({ type: "channel", channelId: "UCabcdefghijklmnopqrstuv" });
    expect(resolveYouTubeUrl("https://www.youtube.com/@ExampleCreator")).toMatchObject({
      type: "channel-handle",
      handle: "@ExampleCreator",
    });
    expect(resolveYouTubeUrl("@ExampleCreator")).toMatchObject({
      type: "channel-handle",
      handle: "@ExampleCreator",
    });
    expect(resolveYouTubeUrl("https://www.youtube.com/c/SomeName")).toMatchObject({
      type: "channel-handle",
      handle: "SomeName",
    });
  });

  it("resolves playlists (and a watch?v=&list= as a video with a playlist)", () => {
    expect(resolveYouTubeUrl("https://www.youtube.com/playlist?list=PLxxxxxxxxxx")).toMatchObject({
      type: "playlist",
      playlistId: "PLxxxxxxxxxx",
    });
    const withList = resolveYouTubeUrl("https://www.youtube.com/watch?v=vid1&list=PLxxxxxxxxxx");
    expect(withList).toMatchObject({ type: "video", videoId: "vid1", playlistId: "PLxxxxxxxxxx" });
  });

  it("emits provider aliases for the identity graph (evidence)", () => {
    const aliases = aliasesForResolved(
      resolveYouTubeUrl("https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv")
    );
    expect(aliases).toContainEqual({
      namespace: "youtube.channel",
      value: "UCabcdefghijklmnopqrstuv",
    });
  });
});

describe("generic-site subscriptions (TODO 306)", () => {
  it("accepts channel, user, playlist, set and album pages", () => {
    expect(resolveGenericSourceUrl("https://vimeo.com/channels/staffpicks")).toMatchObject({
      provider: "vimeo",
      locator: "https://vimeo.com/channels/staffpicks",
    });
    expect(resolveGenericSourceUrl("https://vimeo.com/someuser")?.provider).toBe("vimeo");
    expect(resolveGenericSourceUrl("https://www.twitch.tv/somestreamer/videos")?.provider).toBe(
      "twitch"
    );
    expect(resolveGenericSourceUrl("https://soundcloud.com/artist/sets/an-ep?si=x")).toMatchObject({
      provider: "soundcloud",
      kind: "audio",
      locator: "https://soundcloud.com/artist/sets/an-ep",
    });
    expect(resolveGenericSourceUrl("https://band.bandcamp.com/")?.provider).toBe("bandcamp");
    expect(resolveGenericSourceUrl("https://band.bandcamp.com/album/first")?.provider).toBe(
      "bandcamp"
    );
    expect(resolveGenericSourceUrl("https://www.dailymotion.com/playlist/x6hynp")?.provider).toBe(
      "dailymotion"
    );
  });

  it("rejects single items, unknown hosts and unsafe URLs", () => {
    expect(resolveGenericSourceUrl("https://vimeo.com/123456789")).toBeNull();
    expect(resolveGenericSourceUrl("https://www.dailymotion.com/video/x7tgad0")).toBeNull();
    expect(resolveGenericSourceUrl("https://soundcloud.com/artist/a-track/extra")).toBeNull();
    expect(resolveGenericSourceUrl("https://archive.org/details/collection")).toBeNull();
    expect(resolveGenericSourceUrl("https://vimeo.com.evil.example/channels/x")).toBeNull();
    expect(resolveGenericSourceUrl("http://vimeo.com/channels/x")).toBeNull();
    expect(resolveGenericSourceUrl("https://u:p@vimeo.com/channels/x")).toBeNull();
  });

  it("keeps listed items on the subscribed site", () => {
    expect(isGenericItemOf("vimeo", "https://vimeo.com/123456789")).toBe(true);
    expect(isGenericItemOf("vimeo", "https://evil.example/video.mp4")).toBe(false);
    expect(isGenericItemOf("soundcloud", "https://vimeo.com/123")).toBe(false);
    expect(isGenericItemOf("bandcamp", "")).toBe(false);
  });
});

describe("generic subscription locators after review", () => {
  it("normalizes, keeps Twitch's archive filter and rejects reserved pages", () => {
    expect(resolveGenericSourceUrl("https://vimeo.com/channels/maker/")?.locator).toBe(
      "https://vimeo.com/channels/maker"
    );
    expect(
      resolveGenericSourceUrl("https://www.twitch.tv/someone/videos?filter=archives&x=1")?.locator
    ).toBe("https://www.twitch.tv/someone/videos?filter=archives");
    expect(resolveGenericSourceUrl("https://vimeo.com/upload")).toBeNull();
    expect(resolveGenericSourceUrl("https://soundcloud.com/discover")).toBeNull();
    expect(resolveGenericSourceUrl("https://bandcamp.com/")).toBeNull();
    expect(resolveGenericSourceUrl("https://daily.bandcamp.com/")).toBeNull();
  });

  it("accepts SoundCloud set entries named by their API URL", () => {
    expect(isGenericItemOf("soundcloud", "https://api-v2.soundcloud.com/tracks/123456")).toBe(true);
    expect(isGenericItemOf("vimeo", "https://api-v2.soundcloud.com/tracks/123456")).toBe(false);
    expect(isGenericItemOf("soundcloud", "https://api-v2.soundcloud.com/me")).toBe(false);
  });
});
