import { describe, expect, it } from "vitest";
import { clientsByProtocol, priorityToBecomeDefault } from "./client-defaults.js";

const clients = [
  { id: "q", name: "qBittorrent", enabled: true, priority: 10, protocol: "torrent" },
  { id: "t", name: "Transmission", enabled: true, priority: 10, protocol: "torrent" },
  { id: "d", name: "Deluge", enabled: false, priority: 99, protocol: "torrent" },
  { id: "s", name: "SABnzbd", enabled: true, priority: 5, protocol: "usenet" },
  { id: "x", name: "Unknown", enabled: true, priority: 1, protocol: null },
];

describe("default client per protocol (ST054)", () => {
  it("names the client the router picks: highest priority, then name in byte order", () => {
    const groups = clientsByProtocol(clients);
    // like SQLite's binary collation, "Transmission" sorts before "qBittorrent"
    expect(groups.map((group) => [group.protocol, group.current.id])).toEqual([
      ["torrent", "t"],
      ["usenet", "s"],
    ]);
    expect(groups[0]!.clients.map((client) => client.id)).toEqual(["t", "q"]);
  });
  it("computes the one priority change that makes another client the default", () => {
    expect(priorityToBecomeDefault(clients, "q")).toBe(11);
    expect(priorityToBecomeDefault(clients, "t")).toBeNull();
    expect(priorityToBecomeDefault(clients, "d")).toBeNull();
    expect(priorityToBecomeDefault(clients, "s")).toBeNull();
  });
});
