import { describe, expect, it } from "vitest";
import { parseNotificationPreview } from "./notification-preview.js";

describe("ST083 notification preview", () => {
  const preview = { format: "embed", title: "Import completed", text: "Media was imported.", link: null };

  it("reads a well-formed answer, keeping an unsupported kind as an honest null", () => {
    expect(
      parseNotificationPreview({
        kind: "discord",
        publicUrlConfigured: false,
        previews: [
          { eventClass: "IMPORT_COMPLETED", label: "Import completed", preview },
          { eventClass: "IMPORT_FAILED", label: "Import failed", preview: null },
        ],
      })
    ).toEqual({
      kind: "discord",
      publicUrlConfigured: false,
      previews: [
        { eventClass: "IMPORT_COMPLETED", label: "Import completed", preview },
        { eventClass: "IMPORT_FAILED", label: "Import failed", preview: null },
      ],
    });
  });

  it("refuses a malformed answer", () => {
    expect(parseNotificationPreview({ kind: "discord", publicUrlConfigured: false, previews: [{ eventClass: "X", label: "x", preview: { ...preview, format: "html" } }] })).toBeNull();
    expect(parseNotificationPreview({ kind: "discord", previews: [] })).toBeNull();
  });
});
