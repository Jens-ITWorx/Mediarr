import { expect, it } from "vitest";
import { blackholeProtocol } from "./blackhole-settings.js";

it("keeps old configurations and older drafts on the legacy torrent protocol", () => {
  expect(blackholeProtocol(undefined)).toBe("torrent");
  expect(blackholeProtocol({ watchDir: "/watch", outputDir: "/downloads" })).toBe("torrent");
  expect(blackholeProtocol({ protocol: undefined })).toBe("torrent");
});
it.each(["torrent", "usenet"])("preserves configured %s through form reads and submit normalization", (protocol) => {
  const selected = blackholeProtocol({ protocol, watchDir: "/watch" });
  expect(selected).toBe(protocol);
  expect(blackholeProtocol({ protocol: selected })).toBe(protocol);
});
