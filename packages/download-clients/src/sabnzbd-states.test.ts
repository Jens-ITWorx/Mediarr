import { describe, expect, it } from "vitest";
import type { SafeHttpClient, SafeRequestOptions, SafeResponse } from "@mediarr/networking";
import { SabnzbdAdapter } from "./sabnzbd.js";
import { NzbgetAdapter } from "./nzbget.js";
import type { ClientConfig } from "./types.js";

/**
 * SABnzbd reports an item in HISTORY while post-processing is still running (Queued, Verifying,
 * Repairing, Extracting, Moving, Running). Mapping those to "completed" made the orchestrator
 * import a partially extracted directory. Only the terminal "Completed" status may claim the
 * payload is fully present; every other non-failed history status is still in flight.
 */

function fakeHttp(history: Array<Record<string, unknown>>): SafeHttpClient {
  return {
    async request(rawUrl: string | URL, _options: SafeRequestOptions = {}): Promise<SafeResponse> {
      const url = String(rawUrl);
      const payload = url.includes("mode=queue")
        ? { queue: { slots: [] } }
        : { history: { slots: history } };
      const body = Buffer.from(JSON.stringify(payload), "utf8");
      return {
        statusCode: 200,
        headers: {},
        body,
        url,
        text: () => body.toString("utf8"),
        json: () => JSON.parse(body.toString("utf8")) as unknown,
      };
    },
  } as unknown as SafeHttpClient;
}

const config: ClientConfig = {
  id: "sab-1",
  name: "SAB",
  kind: "sabnzbd",
  host: "localhost",
  port: 8080,
  useSsl: false,
  urlBase: null,
  username: null,
  password: null,
  apiKey: "key",
  category: null,
  settings: {},
};

function historySlot(status: string): Record<string, unknown> {
  return {
    nzo_id: `nzo-${status}`,
    name: `release-${status}`,
    status,
    bytes: 1_000,
    storage: `/downloads/complete/release-${status}`,
    category: "movies",
  };
}

describe("SABnzbd history state normalization", () => {
  it("reads queue before targeted old history and refuses an incomplete history response", async () => {
    const calls: URL[] = [];
    let broken = false;
    const http = { request: async (rawUrl: string | URL) => {
      const url = new URL(String(rawUrl)); calls.push(url);
      const payload = url.searchParams.get("mode") === "queue"
        ? { queue: { slots: [{ nzo_id: "active", filename: "Active", status: "Downloading", mb: "1.5" }] } }
        : broken ? {} : { history: { slots: [historySlot("Completed")] } };
      const body = Buffer.from(JSON.stringify(payload));
      return { statusCode: 200, headers: {}, body, url: String(rawUrl), text: () => body.toString(), json: () => payload };
    } } as unknown as SafeHttpClient;
    const adapter = new SabnzbdAdapter(http);
    const jobs = await adapter.getJobs(config, { externalIds: ["nzo-Completed", "old-id"] });
    expect(calls.map((url) => url.searchParams.get("mode"))).toEqual(["queue", "history"]);
    expect(calls[1]?.searchParams.get("nzo_ids")).toBe("nzo-Completed,old-id");
    expect(jobs.find((job) => job.externalId === "active")?.sizeBytes).toBe(1_572_864);
    expect(jobs.find((job) => job.externalId === "nzo-Completed")?.state).toBe("completed");
    expect(adapter.capabilities.reportsTransferRates).toBe(false);
    expect(new NzbgetAdapter(http).capabilities.reportsTransferRates).toBe(false);
    broken = true;
    await expect(adapter.getJobs(config)).rejects.toThrow("history listing is unavailable");
  });
  it("treats only the terminal Completed status as payload-fully-present", async () => {
    const inFlight = ["Queued", "Verifying", "Repairing", "Extracting", "Moving", "Running"];
    const adapter = new SabnzbdAdapter(
      fakeHttp([...inFlight.map(historySlot), historySlot("Completed"), historySlot("Failed")])
    );
    const jobs = await adapter.getJobs(config);
    const byId = new Map(jobs.map((j) => [j.externalId, j]));

    for (const status of inFlight) {
      const job = byId.get(`nzo-${status}`)!;
      expect(job.state, `history status ${status} must NOT trigger import`).toBe("downloading");
      expect(job.progress).toBeLessThan(1);
      expect(job.busy).toBe(true);
    }

    const completed = byId.get("nzo-Completed")!;
    expect(completed.state).toBe("completed");
    expect(completed.progress).toBe(1);
    expect(completed.contentPath).toBe("/downloads/complete/release-Completed");

    const failed = byId.get("nzo-Failed")!;
    expect(failed.state).toBe("failed");
    expect(failed.errorMessage).toBeTruthy();
  });
});

describe("NZBGet processing and warning states", () => {
  it("holds processing and disk-space warnings, fails damaged content, and completes only success", async () => {
    const statuses = ["SUCCESS/ALL", "WARNING/DAMAGED", "WARNING/REPAIRABLE", "WARNING/PASSWORD", "WARNING/SPACE", "WARNING/UNKNOWN", "FAILURE/UNPACK", "DELETED/MANUAL"];
    const processing = ["PP_QUEUED", "REPAIRING", "UNPACKING", "MOVING", "VERIFYING_SOURCES"];
    const http = {
      request: async (_url: string | URL, options: SafeRequestOptions = {}) => {
        const rpc = JSON.parse(String(options.body)) as { method: string };
        const result = rpc.method === "listgroups"
          ? processing.map((Status, index) => ({ NZBID: index + 100, NZBName: Status, Status, FileSizeHi: 0, FileSizeLo: 100, RemainingSizeHi: 0, RemainingSizeLo: 0, Category: "", DestDir: "/downloads" }))
          : statuses.map((Status, index) => ({ NZBID: index, Kind: "NZB", Name: Status, Status, FileSizeHi: 0, FileSizeLo: 100, Category: "", DestDir: "/downloads" }));
        const body = Buffer.from(JSON.stringify({ result }));
        return { statusCode: 200, headers: {}, body, url: "http://nzbget/", text: () => body.toString(), json: () => ({ result }) };
      },
    } as unknown as SafeHttpClient;
    const jobs = await new NzbgetAdapter(http).getJobs({ ...config, kind: "nzbget" });
    const byStatus = new Map(jobs.map((job) => [job.name, job]));
    for (const status of processing)
      expect(byStatus.get(status)).toMatchObject({ state: "downloading", busy: true, progress: 1 });
    expect(byStatus.get("SUCCESS/ALL")?.state).toBe("completed");
    for (const status of ["WARNING/DAMAGED", "WARNING/REPAIRABLE", "WARNING/PASSWORD", "FAILURE/UNPACK", "DELETED/MANUAL"])
      expect(byStatus.get(status)).toMatchObject({ state: "failed", errorMessage: status });
    for (const status of ["WARNING/SPACE", "WARNING/UNKNOWN"])
      expect(byStatus.get(status)).toMatchObject({ state: "paused", errorMessage: status });
  });
});
