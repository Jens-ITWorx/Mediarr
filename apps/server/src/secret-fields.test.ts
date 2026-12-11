import { describe, expect, it } from "vitest";
import { NOTIFICATION_SECRET_KEY_RE } from "./services/secret-fields.js";

describe("notification credential fields", () => {
  it.each(["authorizationHeader", "authHeader", "credential", "webhookUrl", "apiToken"])(
    "classifies %s as secret",
    (key) => expect(NOTIFICATION_SECRET_KEY_RE.test(key)).toBe(true)
  );
});
