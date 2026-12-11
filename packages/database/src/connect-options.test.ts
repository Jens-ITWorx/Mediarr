import { describe, expect, it } from "vitest";
import { postgresPoolConfig } from "./connect.js";

describe("PostgreSQL pool liveness bounds", () => {
  it("never leaves connection acquisition or statements unbounded", () => {
    expect(postgresPoolConfig("postgres://example.invalid/mediarr")).toMatchObject({
      max: 10,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 30_000,
      query_timeout: 35_000,
      application_name: "mediarr",
    });
  });

  it("allows deliberate tighter bounds for short-lived administrative/test pools", () => {
    expect(
      postgresPoolConfig("postgres://example.invalid/mediarr", {
        max: 2,
        connectionTimeoutMs: 1_000,
        statementTimeoutMs: 5_000,
        queryTimeoutMs: 6_000,
      })
    ).toMatchObject({
      max: 2,
      connectionTimeoutMillis: 1_000,
      statement_timeout: 5_000,
      query_timeout: 6_000,
    });
  });
});
