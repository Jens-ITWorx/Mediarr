import { describe, expect, it } from "vitest";
import { ROLE_ACTION_MATRIX } from "@mediarr/contracts/role-actions";
import { roleRightsRows } from "./role-rights.js";

describe("rights per role (SN102)", () => {
  it("lists every enforced action once", () => {
    expect(roleRightsRows().map((row) => row.action).sort()).toEqual(Object.keys(ROLE_ACTION_MATRIX).sort());
  });
  it("follows the enforced matrix", () => {
    const rows = Object.fromEntries(roleRightsRows().map((row) => [row.action, row.allowed]));
    expect(rows.READ_SEARCH).toEqual({ admin: true, operator: true, user: true });
    expect(rows.ACQUIRE_MUTATE).toEqual({ admin: true, operator: true, user: false });
    expect(rows.ADMIN_CONFIGURATION).toEqual({ admin: true, operator: false, user: false });
    expect(rows.SECURITY_CONTROL).toEqual({ admin: true, operator: false, user: false });
  });
});
