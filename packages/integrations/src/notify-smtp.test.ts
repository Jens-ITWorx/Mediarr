import { createServer, type Socket } from "node:net";
import { expect, it } from "vitest";
import { SafeHttpClient } from "@mediarr/networking";
import { deliverNotification } from "./notify.js";

it("keeps comment-separated domain text out of the notification SMTP envelope", async () => {
  const recipients: string[] = [];
  const messageLines: string[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.setEncoding("utf8");
    socket.write("220 fixture ESMTP\r\n");
    let buffer = "";
    let message = false;
    socket.on("data", (chunk) => {
      buffer += chunk;
      let end: number;
      while ((end = buffer.indexOf("\r\n")) !== -1) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (message) {
          if (line === ".") {
            message = false;
            socket.write("250 queued\r\n");
          } else messageLines.push(line);
        } else if (/^EHLO /i.test(line)) {
          socket.write("250-fixture\r\n250 SIZE 1048576\r\n");
        } else if (/^MAIL FROM:/i.test(line)) {
          socket.write("250 sender accepted\r\n");
        } else if (/^RCPT TO:/i.test(line)) {
          recipients.push(line);
          socket.write("250 recipient accepted\r\n");
        } else if (line === "DATA") {
          message = true;
          socket.write("354 send message\r\n");
        } else if (line === "QUIT") {
          socket.end("221 bye\r\n");
        } else socket.write("500 unsupported fixture command\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture address missing");
    await deliverNotification(
      new SafeHttpClient({ allowPrivateHosts: [] }),
      "smtp",
      {
        host: "127.0.0.1",
        port: address.port,
        secure: false,
        from: "mediarr@example.test",
        // GHSA-g57g-f23g-4646: previously produced user@example.test evil.test.
        to: '"user"@example.test(x)evil.test',
      },
      {
        event: "fixture.completed",
        title: "Fixture notification",
        body: "Synthetic delivery only",
        occurredAt: "2026-10-01T00:00:00.000Z",
      }
    );
    expect(recipients).toEqual(["RCPT TO:<user@example.test>"]);
    expect(messageLines).toContain("Subject: Fixture notification");
    expect(messageLines).toContain("Synthetic delivery only");
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
