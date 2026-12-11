import { describe, expect, it } from "vitest";
import {
  describeRemoteStream,
  matchesRemoteStreamReceipt,
  remoteStreamDraft,
  type RemoteStreamResponse,
  type RemoteStreamState,
} from "./remote-stream-throttle.js";

const state = (patch: Partial<RemoteStreamState>): RemoteStreamState => ({
  checkedAt: "2026-11-10T20:00:00.000Z",
  active: false,
  reason: "no-remote-stream",
  remoteSessions: 0,
  lanSessions: 0,
  unknownSessions: 0,
  serversChecked: 1,
  serversFailed: 0,
  externalChanges: "allowed",
  applied: null,
  ...patch,
});
const response = (patch: Partial<RemoteStreamResponse>): RemoteStreamResponse => ({
  settings: { version: 1, enabled: true, downloadKiBps: 512, uploadKiBps: null },
  state: null,
  supportedClients: 1,
  mediaServers: 1,
  ...patch,
});

describe("FE010 remote stream state line", () => {
  it("says off, missing prerequisites and not-yet-checked honestly", () => {
    expect(describeRemoteStream(response({ settings: { version: 1, enabled: false, downloadKiBps: null, uploadKiBps: null } })).tone).toBe("neutral");
    expect(describeRemoteStream(response({ mediaServers: 0 })).tone).toBe("warning");
    expect(describeRemoteStream(response({ supportedClients: 0 })).tone).toBe("warning");
    expect(describeRemoteStream(response({ state: null })).tone).toBe("neutral");
  });

  it("only claims lowered once the bandwidth pass recorded it, and names Observe suppression", () => {
    const active = state({ active: true, reason: "remote-stream", remoteSessions: 1 });
    expect(describeRemoteStream(response({ state: active })).tone).toBe("info");
    expect(describeRemoteStream(response({ state: { ...active, applied: { active: true, at: "x" } } })).tone).toBe("success");
    const suppressed = describeRemoteStream(response({ state: { ...active, externalChanges: "suppressed" } }));
    expect(suppressed.tone).toBe("warning");
    expect(describeRemoteStream(response({ state: state({ applied: { active: true, at: "x" } }) })).tone).toBe("info");
    expect(describeRemoteStream(response({ state: state({ reason: "check-failed" }) })).tone).toBe("warning");
  });

  it("builds a savable draft only with valid limits", () => {
    expect(remoteStreamDraft(true, "", "")).toBeNull();
    expect(remoteStreamDraft(true, "abc", "")).toBeNull();
    expect(remoteStreamDraft(false, "", "")).toEqual({ version: 1, enabled: false, downloadKiBps: null, uploadKiBps: null });
    const draft = remoteStreamDraft(true, "512", "")!;
    expect(draft.downloadKiBps).toBe(512);
    expect(matchesRemoteStreamReceipt({ settings: draft }, draft)).toBe(true);
    expect(matchesRemoteStreamReceipt({ settings: { ...draft, enabled: false } }, draft)).toBe(false);
  });
});
