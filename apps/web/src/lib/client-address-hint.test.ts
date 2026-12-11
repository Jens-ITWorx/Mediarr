import { describe, expect, it } from "vitest";
import { parseClientAddress, suggestClient } from "./client-address-hint.js";

const ports = { qbittorrent: 8080, transmission: 9091, deluge: 8112, sabnzbd: 8080, nzbget: 6789, rtorrent: 80 };
const supported = Object.keys(ports);

describe("ST056 client address hint (no probing)", () => {
  it("reads a pasted web address into host, port, HTTPS and URL base", () => {
    expect(parseClientAddress("http://nas.local:9091/transmission/web/")).toEqual({ host: "nas.local", port: 9091, useSsl: false, urlBase: "/transmission" });
    expect(parseClientAddress("https://[fd00::5]:8112")).toEqual({ host: "fd00::5", port: 8112, useSsl: true, urlBase: "" });
    expect(parseClientAddress("192.168.1.20")).toBeNull();
    expect(parseClientAddress("http://")).toBeNull();
  });
  it("suggests the type from the path or the well-known port", () => {
    expect(suggestClient({ host: "http://nas:9091/transmission/web/", port: "8080", kind: "qbittorrent" }, supported, ports)).toMatchObject({ kinds: ["transmission"], mismatch: true });
    expect(suggestClient({ host: "http://nas:8080/sabnzbd", port: "", kind: "qbittorrent" }, supported, ports)?.kinds).toEqual(["sabnzbd"]);
    // 8080 is both qBittorrent and SABnzbd: both are named, the chosen one fits
    expect(suggestClient({ host: "http://nas:8080", port: "", kind: "qbittorrent" }, supported, ports)).toMatchObject({ kinds: ["qbittorrent", "sabnzbd"], mismatch: false });
  });
  it("warns when a typed port belongs to another type, and is quiet when it fits", () => {
    expect(suggestClient({ host: "nas", port: "8112", kind: "qbittorrent" }, supported, ports)).toEqual({ parsed: null, kinds: ["deluge"], mismatch: true });
    expect(suggestClient({ host: "nas", port: "8112", kind: "deluge" }, supported, ports)).toBeNull();
    expect(suggestClient({ host: "nas", port: "12345", kind: "deluge" }, supported, ports)).toBeNull();
    expect(suggestClient({ host: "nas", port: "80", kind: "deluge" }, supported, ports)).toBeNull();
  });
});
