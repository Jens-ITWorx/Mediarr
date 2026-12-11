import { describe, expect, it } from "vitest";
import { resolveGenericMediaUrl } from "./identity.js";

describe("generic yt-dlp sites", () => {
  it("accepts allow-listed https item URLs with a stable provider family", () => {
    expect(resolveGenericMediaUrl("https://vimeo.com/123456")).toMatchObject({
      provider: "vimeo",
      kind: "video",
    });
    expect(resolveGenericMediaUrl("https://artist.bandcamp.com/track/song")).toMatchObject({
      provider: "bandcamp",
      kind: "audio",
    });
    expect(resolveGenericMediaUrl("https://soundcloud.com/a/b")).toMatchObject({
      provider: "soundcloud",
      kind: "audio",
    });
    expect(resolveGenericMediaUrl("https://clips.twitch.tv/Some")).toMatchObject({
      provider: "twitch",
    });
  });

  it("never passes other hosts, plain http, credentials, ports or bare hosts to the extractor", () => {
    for (const url of [
      "https://192.168.1.10/video",
      "http://vimeo.com/1",
      "https://user:pw@vimeo.com/1",
      "https://vimeo.com:8443/1",
      "https://vimeo.com/",
      "https://evil.example/vimeo.com/1",
      "https://vimeo.com.evil.example/1",
      "file:///etc/passwd",
    ])
      expect(resolveGenericMediaUrl(url), url).toBeNull();
  });
});
