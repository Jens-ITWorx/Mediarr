import { describe, expect, it } from "vitest";
import { cookieExpiryState, dateTimeLocalToIso } from "./cookie-expiry.js";

describe("ST075 cookie expiry", () => {
  const now = new Date("2030-01-01T00:00:00Z");
  it("warns within a day and after expiry; unknown without a date", () => {
    expect(cookieExpiryState(null, now)).toBe("unknown");
    expect(cookieExpiryState("garbage", now)).toBe("unknown");
    expect(cookieExpiryState("2030-01-03T00:00:00Z", now)).toBe("ok");
    expect(cookieExpiryState("2030-01-01T23:00:00Z", now)).toBe("soon");
    expect(cookieExpiryState("2030-01-01T00:00:00Z", now)).toBe("expired");
  });
  it("reads a datetime-local value as an instant", () => {
    expect(dateTimeLocalToIso("")).toBeNull();
    expect(dateTimeLocalToIso("tomorrow")).toBeNull();
    const iso = dateTimeLocalToIso("2030-05-06T07:08");
    expect(iso && new Date(iso).getMinutes()).toBe(8);
  });
});
