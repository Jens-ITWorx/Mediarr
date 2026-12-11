import { lookup } from "node:dns/promises";
import net from "node:net";
import tls from "node:tls";
import { MqttClient } from "mqtt";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import { isHostAllowlisted, isPrivateAddress, type TargetPolicy } from "@mediarr/networking";

export interface HomeAssistantBroker { host: string; port: number; tls: boolean; username?: string; password?: string }
export interface HomeAssistantSensorSnapshot { activeDownloads: number | null; freeSpaceBytes: number | null; attention: number | null; newTitlesToday: number | null }
const sensors = [
  ["activeDownloads", "Observed Mediarr downloads in progress"],
  ["freeSpaceBytes", "Minimum free space across sampled library roots"],
  ["attention", "Open attention points"],
  ["newTitlesToday", "New registered titles today UTC"],
] as const;
async function bounded<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  let cancel: (() => void) | undefined;
  try { return await Promise.race([work, new Promise<never>((_, reject) => { cancel = () => reject(new Error("MQTT operation stopped")); signal.addEventListener("abort", cancel, { once: true }); if (signal.aborted) cancel(); })]); }
  finally { if (cancel) signal.removeEventListener("abort", cancel); }
}

/** HA component discovery. State is deliberately unretained and expires when publishing stops.
 * https://www.home-assistant.io/integrations/sensor.mqtt/ */
export function homeAssistantMessages(deviceId: string, snapshot: HomeAssistantSensorSnapshot) {
  if (!/^mediarr_[a-f0-9]{32}$/.test(deviceId)) throw new Error("Invalid MQTT device identity");
  return sensors.flatMap(([key, name]) => {
    const value = snapshot[key];
    if (value !== null && (!Number.isSafeInteger(value) || value < 0)) throw new Error("Invalid MQTT sensor value");
    const topic = `mediarr/${deviceId}/${key}/state`;
    return [
      { topic: `homeassistant/sensor/${deviceId}/${key}/config`, retain: true, payload: JSON.stringify({ name, unique_id: `${deviceId}_${key}`, state_topic: topic, expire_after: 180, qos: 1, state_class: "measurement", device: { identifiers: [deviceId], name: "Mediarr", manufacturer: "Mediarr" }, ...(key === "freeSpaceBytes" ? { device_class: "data_size", unit_of_measurement: "B" } : {}) }) },
      { topic, retain: false, payload: value === null ? "None" : String(value) },
    ];
  });
}

/** One bounded connection, no subscriptions, automatic reconnect, offline queue or background replay. */
export async function publishHomeAssistantMqtt(broker: HomeAssistantBroker, deviceId: string, snapshot: HomeAssistantSensorSnapshot, options: {
  policy: TargetPolicy; signal: AbortSignal; authorize: () => Promise<EffectCapability>;
}) {
  if (!/^(?:[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?|[a-f0-9:]+)$/i.test(broker.host) || broker.host.includes("..") || !Number.isInteger(broker.port) || broker.port < 1 || broker.port > 65535) throw new Error("Invalid MQTT broker address");
  if ((broker.username?.length ?? 0) > 128 || (broker.password?.length ?? 0) > 1024 || (broker.password && !broker.username)) throw new Error("Invalid MQTT broker credentials");
  const messages = homeAssistantMessages(deviceId, snapshot);
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]);
  signal.throwIfAborted();
  const addresses = net.isIP(broker.host) ? [{ address: broker.host, family: net.isIP(broker.host) }] : await bounded(lookup(broker.host, { all: true }), signal);
  if (!addresses.length || addresses.length > 32 || (!isHostAllowlisted(broker.host, options.policy) && addresses.some(item => isPrivateAddress(item.address)))) throw new Error("MQTT broker is outside the configured network policy");
  const address = addresses[0]!;
  signal.throwIfAborted(); assertCapability(await options.authorize(), "EXTERNAL_MUTATION", "home-assistant.publish"); signal.throwIfAborted();
  let socket: net.Socket | undefined;
  const client = new MqttClient(() => {
    socket = broker.tls ? tls.connect({ host: address.address, port: broker.port, servername: net.isIP(broker.host) ? undefined : broker.host, rejectUnauthorized: true, minVersion: "TLSv1.2" }) : net.createConnection({ host: address.address, port: broker.port });
    return socket;
  }, { clientId: deviceId, protocolVersion: 4, clean: true, reconnectPeriod: 0, connectTimeout: 8000, keepalive: 30, resubscribe: false, queueQoSZero: false, ...(broker.username ? { username: broker.username } : {}), ...(broker.password ? { password: broker.password } : {}) });
  // The abort listener is present before awaiting CONNECT/PUBACK. Errors never expose broker fields.
  let fail: ((error: Error) => void) | undefined;
  const failed = new Promise<never>((_, reject) => { fail = reject; });
  const stop = () => { socket?.destroy(); fail?.(new Error("MQTT publication stopped before all acknowledgements")); };
  const error = () => fail?.(new Error("MQTT broker acknowledgement is unavailable"));
  client.on("error", error); client.on("close", error); signal.addEventListener("abort", stop, { once: true });
  try {
    signal.throwIfAborted();
    await Promise.race([new Promise<void>(resolve => client.once("connect", () => resolve())), failed]);
    for (const message of messages) {
      signal.throwIfAborted(); assertCapability(await options.authorize(), "EXTERNAL_MUTATION", "home-assistant.publish"); signal.throwIfAborted();
      await Promise.race([client.publishAsync(message.topic, message.payload, { qos: 1, retain: message.retain }), failed]);
    }
    return { acknowledgedMessages: messages.length };
  } finally {
    signal.removeEventListener("abort", stop);
    client.removeListener("close", error); client.end(true); socket?.destroy();
  }
}
