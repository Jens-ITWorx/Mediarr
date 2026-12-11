import { describe, expect, it } from "vitest";
import type { SafeHttpClient, SafeResponse } from "@mediarr/networking";
import { DelugeAdapter, type ClientConfig } from "./index.js";

function response(value: unknown, headers: SafeResponse["headers"] = {}): SafeResponse {
  const text = JSON.stringify(value);
  return {
    statusCode: 200,
    headers,
    body: Buffer.from(text),
    url: "http://deluge/json",
    text: () => text,
    json: () => value,
  };
}

const config: ClientConfig = {
  id: "deluge",
  name: "Deluge",
  kind: "deluge",
  host: "deluge",
  port: 8112,
  useSsl: false,
  urlBase: null,
  username: null,
  password: "password",
  apiKey: null,
  category: "mediarr",
  settings: {},
};

describe("Deluge live telemetry", () => {
  it("normalizes rich metrics while preserving transiently missing values as null", async () => {
    let requestedFields: string[] = [];
    const http = {
      request: async (_url: string | URL, options?: { body?: string | Buffer }) => {
        const rpc = JSON.parse(String(options?.body)) as { method: string; params: unknown[] };
        if (rpc.method === "auth.login")
          return response({ result: true }, { "set-cookie": "_session_id=test; HttpOnly" });
        requestedFields = rpc.params[1] as string[];
        return response({
          result: {
            FULL: {
              name: "Full",
              state: "Downloading",
              progress: 25,
              total_size: 4_000,
              total_done: 1_000,
              total_uploaded: 250,
              ratio: 0.25,
              seeding_time: 0,
              eta: 90,
              download_payload_rate: 500,
              upload_payload_rate: 25,
              tracker_status: "Announce OK",
              label: "mediarr",
              save_path: "/downloads",
            },
            TRANSIENT: { name: "Transient", state: "Downloading", progress: 10 },
          },
        });
      },
    } as unknown as SafeHttpClient;
    const jobs = await new DelugeAdapter(http).getJobs(config);
    expect(requestedFields).toEqual(
      expect.arrayContaining([
        "total_done",
        "download_payload_rate",
        "upload_payload_rate",
        "tracker_status",
      ])
    );
    expect(jobs[0]).toMatchObject({
      externalId: "full",
      downloadedBytes: 1_000,
      sizeBytes: 4_000,
      downloadSpeedBytesPerSecond: 500,
      uploadSpeedBytesPerSecond: 25,
      etaSeconds: 90,
      ratio: 0.25,
      trackerState: "Announce OK",
      category: "mediarr",
    });
    expect(jobs[1]).toMatchObject({
      externalId: "transient",
      downloadedBytes: null,
      sizeBytes: null,
      downloadSpeedBytesPerSecond: null,
      uploadSpeedBytesPerSecond: null,
      etaSeconds: null,
      ratio: null,
      trackerState: null,
      savePath: null,
    });
  });
});
