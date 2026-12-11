import { describe, expect, it } from "vitest";
import { sessionDevice, sessionNetwork } from "./session-context.js";

describe("session context (ST091)", () => {
  it("tells the home network from outside", () => {
    for (const ip of ["192.168.53.20", "10.0.0.5", "172.20.1.1", "127.0.0.1", "::1", "::ffff:192.168.1.2", "fd12:3456::1", "fe80::1", "100.101.1.2"])
      expect(sessionNetwork(ip), ip).toBe("lan");
    for (const ip of ["81.82.83.84", "172.32.0.1", "2a02:1810::1", "::ffff:8.8.8.8"])
      expect(sessionNetwork(ip), ip).toBe("external");
    expect(sessionNetwork(null)).toBe("unknown");
    expect(sessionNetwork("not-an-ip")).toBe("unknown");
  });
  it("names the kind of device", () => {
    expect(sessionDevice("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148")).toBe("phone");
    expect(sessionDevice("Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/120 Mobile Safari/537.36")).toBe("phone");
    expect(sessionDevice("Mozilla/5.0 (Linux; Android 14; SM-X710) Chrome/120 Safari/537.36")).toBe("tablet");
    expect(sessionDevice("Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X)")).toBe("tablet");
    expect(sessionDevice("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120")).toBe("desktop");
    expect(sessionDevice(null)).toBe("unknown");
  });
});
