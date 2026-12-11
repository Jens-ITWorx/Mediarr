import { describe, expect, it } from "vitest";
import { readablePath, settingsChangeReview } from "./settings-change-review.js";

describe("readablePath", () => {
  it("reads a code path as words and list positions as one-based numbers", () => {
    expect(readablePath(["audioPolicy", "target", "codec"])).toBe("Audio policy › Target › Codec");
    expect(readablePath(["mappings", "1", "remote_path"])).toBe("Mappings › #2 › Remote path");
  });
});

describe("settingsChangeReview", () => {
  it("omits unchanged fields and reports old and new values", () => {
    expect(
      settingsChangeReview(
        { name: "A", enabled: true },
        { name: "B", enabled: true },
        { name: "Name" }
      )
    ).toEqual([{ field: "Name", oldValue: "A", newValue: "B" }]);
  });
  it("never returns secret values", () => {
    const result = settingsChangeReview({ apiKey: "old-secret" }, { apiKey: "new-secret" });
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(result[0]).toMatchObject({ oldValue: "••••", newValue: "••••" });
  });
  it("masks nested credentials and credential-bearing arrays", () => {
    const result = settingsChangeReview(
      {
        settings: {
          credentials: { apiKey: "nested-old", region: "a" },
          mappings: [{ token: "array-old" }],
        },
      },
      {
        settings: {
          credentials: { apiKey: "nested-new", region: "b" },
          mappings: [{ token: "array-new" }],
        },
      }
    );
    expect(JSON.stringify(result)).not.toMatch(/nested-old|nested-new|array-old|array-new/);
    expect(result).toContainEqual({
      field: "Settings › Credentials",
      oldValue: "••••",
      newValue: "••••",
    });
    expect(result).toContainEqual({
      field: "Settings › Mappings",
      oldValue: "••••",
      newValue: "••••",
    });
  });
  it("masks URL credentials, sensitive query and fragment values, and JSON secrets on both sides", () => {
    const before = {
      endpoint: "https://old-user:old-pass@example.test/api?api_key=old-query",
      fragment: "https://example.test/callback#access_token=old-fragment",
      serialized: '{"nested":{"clientSecret":"old-json"}}',
      endpoints: ["https://example.test/?password=old-array"],
    };
    const after = {
      endpoint: "https://new-user:new-pass@example.test/api?api_key=new-query",
      fragment: "https://example.test/callback#access_token=new-fragment",
      serialized: '{"nested":{"clientSecret":"new-json"}}',
      endpoints: ["https://example.test/?password=new-array"],
    };
    const result = settingsChangeReview(before, after);
    const output = JSON.stringify(result);
    expect(output).not.toMatch(
      /old-user|old-pass|new-user|new-pass|old-query|new-query|old-fragment|new-fragment|old-json|new-json|old-array|new-array/
    );
    expect(result).toEqual([
      { field: "Endpoint", oldValue: "••••", newValue: "••••" },
      { field: "Fragment", oldValue: "••••", newValue: "••••" },
      { field: "Serialized", oldValue: "••••", newValue: "••••" },
      { field: "Endpoints", oldValue: "••••", newValue: "••••" },
    ]);
  });
});
