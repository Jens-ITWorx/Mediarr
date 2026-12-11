import { describe, expect, it } from "vitest";
import { notificationPreview } from "@mediarr/integrations";
import { previewEventMessages } from "@mediarr/notifications";

describe("ST083 provider-shaped notification preview", () => {
  const message = previewEventMessages("https://media.example", new Date("2026-11-10T12:00:00.000Z"))[2]!.message;

  it("shapes the message the way each provider sends it", () => {
    expect(notificationPreview("discord", message)).toEqual({ format: "embed", title: message.title, text: message.body, link: message.link });
    expect(notificationPreview("ntfy", message)).toMatchObject({ format: "push", title: message.title, text: message.body });
    expect(notificationPreview("telegram", message)).toEqual({
      format: "text",
      title: null,
      text: `${message.title}\n${message.body}\n${message.link}`,
      link: null,
    });
    expect(notificationPreview("smtp", message)?.format).toBe("email");
    expect(JSON.parse(notificationPreview("webhook", message)!.text)).toMatchObject({ source: "mediarr", title: message.title });
    expect(notificationPreview("carrier-pigeon", message)).toBeNull();
  });
});
