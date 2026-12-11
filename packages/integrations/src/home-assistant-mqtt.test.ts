import net from "node:net";
import { once } from "node:events";
import { expect, it } from "vitest";
import { permissiveBroker } from "@mediarr/effects/testing";
import { homeAssistantMessages, publishHomeAssistantMqtt } from "./home-assistant-mqtt.js";

async function fixture() {
  const messages: { topic: string; payload: string; retained: boolean }[] = [], sockets = new Set<net.Socket>();
  let connections = 0;
  const server = net.createServer(socket => {
    connections++; sockets.add(socket); socket.on("close", () => sockets.delete(socket)); socket.on("error", () => {});
    let pending = Buffer.alloc(0);
    socket.on("data", chunk => {
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 2) {
        let size = 0, factor = 1, offset = 1, digit = 128;
        while (offset < pending.length && offset < 5 && digit >= 128) { digit = pending[offset++]!; size += (digit & 127) * factor; factor *= 128; }
        if (digit >= 128 || pending.length < offset + size) return;
        const header = pending[0]!, body = pending.subarray(offset, offset + size); pending = pending.subarray(offset + size);
        if (header === 0x10) socket.write(Buffer.from([0x20, 0x02, 0, 0]));
        else if ((header >> 4) === 3) {
          const length = body.readUInt16BE(0), topic = body.subarray(2, 2 + length).toString(), packetId = body.readUInt16BE(2 + length);
          messages.push({ topic, payload: body.subarray(4 + length).toString(), retained: Boolean(header & 1) });
          socket.write(Buffer.from([0x40, 0x02, packetId >> 8, packetId & 255]));
        }
      }
    });
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("No fixture address");
  return { broker: { host: "127.0.0.1", port: address.port, tls: false }, messages, connections: () => connections, close: async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
const id = `mediarr_${"a".repeat(32)}`, snapshot = { activeDownloads: 2, freeSpaceBytes: null, attention: 0, newTitlesToday: 3 };
it("publishes actual QoS1 discovery and nonretained expiring sensor states through an explicitly allowed native broker", async () => {
  const f = await fixture();
  try {
    const result = await publishHomeAssistantMqtt(f.broker, id, snapshot, { policy: { allowPrivateHosts: ["127.0.0.1"] }, signal: new AbortController().signal, authorize: () => permissiveBroker().require("EXTERNAL_MUTATION", "home-assistant.publish") });
    expect(result).toEqual({ acknowledgedMessages: 8 }); expect(f.connections()).toBe(1); expect(f.messages).toHaveLength(8);
    for (const message of f.messages.filter(item => item.retained)) expect(JSON.parse(message.payload)).toMatchObject({ expire_after: 180, qos: 1, state_class: "measurement" });
    expect(f.messages.filter(item => !item.retained).map(item => item.payload)).toEqual(["2", "None", "0", "3"]);
    expect(JSON.stringify(f.messages)).not.toMatch(/token|password|path|titleId|actorId/);
  } finally { await f.close(); }
});
it("refuses private brokers by default and rechecks current authority before every native publish without reconnecting", async () => {
  const f = await fixture(); let checks = 0;
  try {
    const signal = new AbortController().signal;
    await expect(publishHomeAssistantMqtt(f.broker, id, snapshot, { policy: { allowPrivateHosts: [] }, signal, authorize: () => permissiveBroker().require("EXTERNAL_MUTATION", "home-assistant.publish") })).rejects.toThrow("network policy"); expect(f.connections()).toBe(0);
    await expect(publishHomeAssistantMqtt(f.broker, id, snapshot, { policy: { allowPrivateHosts: ["127.0.0.1"] }, signal, authorize: async () => { if (++checks > 3) throw new Error("revoked"); return permissiveBroker().require("EXTERNAL_MUTATION", "home-assistant.publish"); } })).rejects.toThrow("revoked");
    expect(f.connections()).toBe(1); expect(f.messages).toHaveLength(2);
    expect(() => homeAssistantMessages(id, { ...snapshot, attention: -1 })).toThrow("Invalid MQTT sensor value");
  } finally { await f.close(); }
});
