import { describe, expect, it } from "vitest";
import type { HttpRequester } from "@mediarr/networking";
import { arrEventType, arrScriptEnvironment, arrWebhookPayload, type ArrNotificationSubject } from "./arr-notify.js";
import { NOTIFICATION_PROVIDERS, notificationPreview } from "./notify.js";

const at = "2026-12-22T20:00:00.000Z";
const movieSubject: ArrNotificationSubject = {
  instanceName: "Mediarr",
  applicationUrl: "https://mediarr.example",
  movie: { id: 7, title: "Arrival", year: 2016, folderPath: "/movies/Arrival (2016)", tmdbId: 329865, imdbId: "tt2543164" },
  release: { releaseTitle: "Arrival.2016.1080p.BluRay", indexer: "Example", size: null },
  downloadClient: "qBittorrent",
  downloadId: "ABC123",
  filePath: "/movies/Arrival (2016)/Arrival (2016).mkv",
};
const episodeSubject: ArrNotificationSubject = {
  instanceName: "Mediarr",
  applicationUrl: null,
  series: { id: 3, title: "Severance", path: "/tv/Severance", tvdbId: 371980, tmdbId: 95396, imdbId: null, year: 2022 },
  episodes: [{ id: 41, seasonNumber: 2, episodeNumber: 4, title: "Woe's Hollow", airDate: "2025-02-07T02:00:00Z" }],
};

function recorder() {
  const calls: { url: string; headers: Record<string, string>; body: Record<string, unknown>; method: string }[] = [];
  const http = { request: async (url: string | URL, init: { body: string; headers: Record<string, string>; method: string }) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) as Record<string, unknown>, method: init.method });
    return { statusCode: 200, headers: {}, body: Buffer.alloc(0) };
  } } as unknown as HttpRequester;
  return { calls, http };
}

describe("Sonarr/Radarr-shaped notifications", () => {
  it("maps Mediarr's event classes onto *arr event types", () => {
    expect(arrEventType("ACQUISITION_STARTED")).toBe("Grab");
    expect(arrEventType("IMPORT_COMPLETED")).toBe("Download");
    expect(arrEventType("IMPORT_FAILED")).toBe("ManualInteractionRequired");
    expect(arrEventType("UPDATE_AVAILABLE")).toBe("ApplicationUpdate");
    expect(arrEventType("STORAGE_WARNING")).toBe("Health");
    expect(arrEventType("test")).toBe("Test");
  });

  it("writes a Radarr grab with the movie, release and download client", () => {
    const payload = arrWebhookPayload({ event: "ACQUISITION_STARTED", title: "Grabbed", body: "b", occurredAt: at, arr: movieSubject }, "auto");
    expect(payload).toMatchObject({
      eventType: "Grab",
      instanceName: "Mediarr",
      applicationUrl: "https://mediarr.example",
      movie: { id: 7, title: "Arrival", year: 2016, tmdbId: 329865, imdbId: "tt2543164" },
      remoteMovie: { tmdbId: 329865, title: "Arrival" },
      release: { releaseTitle: "Arrival.2016.1080p.BluRay", indexer: "Example" },
      downloadClient: "qBittorrent",
      downloadId: "ABC123",
    });
  });

  it("writes a Sonarr import with the series, episodes and file", () => {
    const payload = arrWebhookPayload({ event: "IMPORT_COMPLETED", title: "Imported", body: "b", occurredAt: at,
      arr: { ...episodeSubject, filePath: "/tv/Severance/Season 2/Severance S02E04.mkv" } }, "auto");
    expect(payload).toMatchObject({
      eventType: "Download",
      series: { id: 3, title: "Severance", tvdbId: 371980, path: "/tv/Severance" },
      episodes: [{ id: 41, seasonNumber: 2, episodeNumber: 4, title: "Woe's Hollow", airDate: "2025-02-07", seriesId: 3 }],
      episodeFile: { relativePath: "Severance S02E04.mkv", path: "/tv/Severance/Season 2/Severance S02E04.mkv" },
      isUpgrade: false,
    });
    expect(payload).not.toHaveProperty("movie");
  });

  it("skips a movie event on a Sonarr-only receiver and a media event without a subject", () => {
    expect(arrWebhookPayload({ event: "IMPORT_COMPLETED", title: "t", body: "b", occurredAt: at, arr: movieSubject }, "sonarr")).toBeNull();
    expect(arrWebhookPayload({ event: "IMPORT_COMPLETED", title: "t", body: "b", occurredAt: at }, "auto")).toBeNull();
  });

  it("turns operational problems into Health messages with a level", () => {
    expect(arrWebhookPayload({ event: "BACKUP_FAILED", title: "Backup failed", body: "disk full", occurredAt: at, severity: "critical" }, "radarr"))
      .toMatchObject({ eventType: "Health", level: "error", message: "Backup failed: disk full", type: "BACKUP_FAILED" });
    expect(arrWebhookPayload({ event: "IMPORT_FAILED", title: "Album failed", body: "b", occurredAt: at }, "auto"))
      .toMatchObject({ eventType: "Health", level: "warning" });
  });

  it("sends the arr webhook with the configured method and authorization", async () => {
    const { calls, http } = recorder();
    await NOTIFICATION_PROVIDERS["arr-webhook"].send(http, { url: "https://receiver.example/hook", method: "PUT", authorizationHeader: "Bearer x" },
      { event: "ACQUISITION_STARTED", title: "t", body: "b", occurredAt: at, arr: episodeSubject });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "https://receiver.example/hook", method: "PUT", headers: { authorization: "Bearer x" } });
    expect(calls[0]!.body.eventType).toBe("Grab");
  });

  it("routes Notifiarr by subject: movies to radarr, episodes to sonarr, with the API key header", async () => {
    const { calls, http } = recorder();
    await NOTIFICATION_PROVIDERS.notifiarr.send(http, { apiKey: "k" }, { event: "IMPORT_COMPLETED", title: "t", body: "b", occurredAt: at, arr: movieSubject });
    await NOTIFICATION_PROVIDERS.notifiarr.send(http, { apiKey: "k" }, { event: "IMPORT_COMPLETED", title: "t", body: "b", occurredAt: at, arr: episodeSubject });
    await NOTIFICATION_PROVIDERS.notifiarr.send(http, { apiKey: "k", app: "radarr" }, { event: "STORAGE_WARNING", title: "t", body: "b", occurredAt: at });
    expect(calls.map((call) => call.url)).toEqual([
      "https://notifiarr.com/api/v1/notification/radarr",
      "https://notifiarr.com/api/v1/notification/sonarr",
      "https://notifiarr.com/api/v1/notification/radarr",
    ]);
    expect(calls[0]!.headers["x-api-key"]).toBe("k");
  });

  it("sends Apprise its title, body, type and optional stateless URLs and tag", async () => {
    const { calls, http } = recorder();
    await NOTIFICATION_PROVIDERS.apprise.send(http, { url: "https://apprise.example/notify", urls: "pbul://token", tag: "media" },
      { event: "BACKUP_FAILED", title: "Backup failed", body: "disk full", occurredAt: at, severity: "critical", link: "https://m.example/x" });
    expect(calls[0]!.body).toEqual({ title: "Backup failed", body: "disk full\nhttps://m.example/x", type: "failure", urls: "pbul://token", tag: "media" });
  });

  it("previews the arr payload as JSON", () => {
    const preview = notificationPreview("arr-webhook", { event: "BACKUP_FAILED", title: "Backup failed", body: "b", occurredAt: at });
    expect(preview?.format).toBe("json");
    expect(JSON.parse(preview?.text ?? "")).toMatchObject({ eventType: "Health" });
  });

  it("gives custom scripts the *arr environment variables", () => {
    const radarr = arrScriptEnvironment({ event: "IMPORT_COMPLETED", title: "t", body: "b", occurredAt: at, arr: movieSubject, resourceRef: "movie:x" }, "auto");
    expect(radarr).toMatchObject({
      radarr_eventtype: "Download",
      radarr_movie_title: "Arrival",
      radarr_movie_tmdbid: "329865",
      radarr_moviefile_path: "/movies/Arrival (2016)/Arrival (2016).mkv",
      radarr_release_title: "Arrival.2016.1080p.BluRay",
      mediarr_event: "IMPORT_COMPLETED",
      mediarr_resource_ref: "movie:x",
    });
    const sonarr = arrScriptEnvironment({ event: "ACQUISITION_STARTED", title: "t", body: "b", occurredAt: at, arr: episodeSubject }, "auto");
    expect(sonarr).toMatchObject({ sonarr_eventtype: "Grab", sonarr_series_tvdbid: "371980", sonarr_release_episodenumbers: "4", sonarr_release_seasonnumber: "2" });
    expect(Object.values(sonarr).every((value) => typeof value === "string")).toBe(true);
  });
});
