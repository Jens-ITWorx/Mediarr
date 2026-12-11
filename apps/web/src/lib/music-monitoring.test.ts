import { describe, expect, it } from "vitest";
import {
  createAlbumMonitoringChange,
  createArtistMonitoringChange,
  musicMonitoringAccess,
  resolveMusicAlbumMonitoring,
  resolveMusicArtistMonitoring,
} from "./music-monitoring.js";

describe("Music monitoring snapshots", () => {
  it("accepts Artist monitoring only when the legacy flag and effective truth agree", () => {
    expect(resolveMusicArtistMonitoring(true, { artist: true, effective: true })).toEqual({
      stored: true,
      effective: true,
    });
    expect(resolveMusicArtistMonitoring(false, { artist: false, effective: false })).toEqual({
      stored: false,
      effective: false,
    });
    expect(resolveMusicArtistMonitoring(true, { artist: true, effective: false })).toBeNull();
    expect(resolveMusicArtistMonitoring(false, { artist: true, effective: true })).toBeNull();
    expect(resolveMusicArtistMonitoring(true, null)).toBeNull();
  });

  it("shows an Album's stored preference separately from parent-suppressed effective truth", () => {
    expect(
      resolveMusicAlbumMonitoring(true, { album: true, artist: true, effective: true }, true)
    ).toEqual({ stored: true, artist: true, effective: true, pausedByArtist: false });
    expect(
      resolveMusicAlbumMonitoring(true, { album: true, artist: false, effective: false }, false)
    ).toEqual({ stored: true, artist: false, effective: false, pausedByArtist: true });
    expect(
      resolveMusicAlbumMonitoring(true, { album: true, artist: false, effective: false }, true)
    ).toBeNull();
    expect(
      resolveMusicAlbumMonitoring(false, { album: true, artist: false, effective: false }, false)
    ).toBeNull();
    expect(resolveMusicAlbumMonitoring(true, null, true)).toBeNull();
    expect(
      resolveMusicAlbumMonitoring(true, { album: true, artist: false, effective: true })
    ).toBeNull();
  });
});

describe("Music monitoring changes", () => {
  it("creates Artist CAS input only from a valid current stored value", () => {
    const current = resolveMusicArtistMonitoring(true, { artist: true, effective: true });
    expect(createArtistMonitoringChange(current, false)).toEqual({
      expectedMonitored: true,
      monitored: false,
    });
    expect(createArtistMonitoringChange(current, true)).toBeNull();
    expect(createArtistMonitoringChange(null, false)).toBeNull();
  });

  it("creates Album CAS input carrying both current parent identity and preference", () => {
    const active = resolveMusicAlbumMonitoring(true, {
      album: true,
      artist: true,
      effective: true,
    });
    expect(createAlbumMonitoringChange(active, "artist-1", false)).toEqual({
      expectedMonitored: true,
      expectedArtistId: "artist-1",
      expectedArtistMonitored: true,
      monitored: false,
    });
    expect(createAlbumMonitoringChange(active, "", false)).toBeNull();
    expect(createAlbumMonitoringChange(active, "artist-1", true)).toBeNull();
    expect(createAlbumMonitoringChange(null, "artist-1", false)).toBeNull();
  });
});

describe("Music monitoring access", () => {
  const ready = {
    sessionReady: true,
    isAdmin: true,
    observeReady: true,
    observe: false,
    detailReady: true,
    monitoringKnown: true,
  };

  it("allows only an admin with fresh session, Observe, detail, and monitoring evidence", () => {
    expect(musicMonitoringAccess(ready)).toEqual({ allowed: true });
    expect(musicMonitoringAccess({ ...ready, isAdmin: false })).toEqual({
      allowed: false,
      reason: "admin-required",
    });
    expect(musicMonitoringAccess({ ...ready, sessionReady: false })).toEqual({
      allowed: false,
      reason: "session-unknown",
    });
    expect(musicMonitoringAccess({ ...ready, observeReady: false })).toEqual({
      allowed: false,
      reason: "observe-unknown",
    });
    expect(musicMonitoringAccess({ ...ready, observe: true })).toEqual({
      allowed: false,
      reason: "observe-active",
    });
    expect(musicMonitoringAccess({ ...ready, detailReady: false })).toEqual({
      allowed: false,
      reason: "detail-unknown",
    });
    expect(musicMonitoringAccess({ ...ready, monitoringKnown: false })).toEqual({
      allowed: false,
      reason: "monitoring-unknown",
    });
  });
});
