import { describe, expect, it } from "vitest";
import { normalizeLayout, phoneLayout, PHONE_FIRST, withPhoneLayout } from "./dashboard-layout.js";

describe("SN005 phone layout", () => {
  it("derives a phone order from desktop with transfers and this week first", () => {
    const desktop = normalizeLayout({ order: ["activity", "thisWeek", "ledger"], hidden: ["digest"] });
    const phone = phoneLayout(desktop);
    expect(phone.order.slice(0, 2)).toEqual([...PHONE_FIRST]);
    expect(phone.order[2]).toBe("activity");
    expect(phone.hidden).toEqual(["digest"]);
    expect(new Set(phone.order).size).toBe(desktop.order.length);
  });

  it("keeps a saved phone layout apart from the desktop one", () => {
    const desktop = normalizeLayout({ order: ["activity"], hidden: [] });
    const stored = withPhoneLayout(desktop, { order: ["recentMovies", "ledger"], hidden: ["activity"] });
    expect(stored.order).toEqual(desktop.order);
    const roundTrip = normalizeLayout(JSON.parse(JSON.stringify(stored)));
    expect(phoneLayout(roundTrip).order.slice(0, 2)).toEqual(["recentMovies", "ledger"]);
    expect(phoneLayout(roundTrip).hidden).toEqual(["activity"]);
    expect(roundTrip.order[0]).toBe("activity");
  });

  it("follows the desktop layout again after a reset and drops unknown phone blocks", () => {
    const stored = normalizeLayout({ order: [], hidden: [], phone: { order: ["nope", "ledger"], hidden: ["nope"] } });
    expect(stored.phone?.order[0]).toBe("ledger");
    expect(stored.phone?.hidden).toEqual([]);
    expect(withPhoneLayout(stored, null).phone).toBeUndefined();
  });
});
