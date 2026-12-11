import { describe, expect, it } from "vitest";
import {
  clientErrorLabel,
  backgroundFailureText,
  diagnosisCopy,
  disabledReasonLabel,
  wantedReasonLabel,
  wantedReasonParts,
} from "./operator-copy.js";
import { t } from "../i18n/messages.js";

it("uses known diagnostic advice but gives unknown stored failures a local-language summary", () => {
  expect(backgroundFailureText("connect ECONNREFUSED 10.0.0.1:80")).toBe(clientErrorLabel("connect ECONNREFUSED 10.0.0.1:80"));
  expect(backgroundFailureText("internal worker stack line 19")).toBe(t("mav.failure.operation"));
});

describe("wantedReasonLabel", () => {
  it("drops the implicit default slot and keeps a named one", () => {
    expect(wantedReasonLabel("default: no present file")).toBe("No file present");
    expect(wantedReasonLabel("uhd: no present file")).toBe("uhd: no file present");
    expect(wantedReasonLabel("default: below WEBDL-1080p")).toBe("Below the WEBDL-1080p target");
  });

  it("shows an unknown reason verbatim", () => {
    expect(wantedReasonLabel("Upgrade wanted: lower bitrate")).toBe("Upgrade wanted: lower bitrate");
  });
});

describe("clientErrorLabel", () => {
  it("names the blocked host and how to fix it", () => {
    const label = clientErrorLabel(
      'Outbound request to "localhost" blocked: resolves only to private addresses'
    );
    expect(label).toContain("localhost");
    expect(label).not.toContain("Outbound");
  });

  it("recognises rejected credentials, refusals, timeouts and unknown hosts", () => {
    expect(clientErrorLabel('Deluge "x": authentication failed')).toContain("rejected");
    expect(clientErrorLabel("connect ECONNREFUSED 10.0.0.1:80")).toContain("refused");
    expect(clientErrorLabel("request timed out")).toContain("respond");
    expect(clientErrorLabel("getaddrinfo ENOTFOUND nope")).toContain("find");
  });

  it("never hides a diagnostic it does not know", () => {
    expect(clientErrorLabel("disk on fire")).toBe("disk on fire");
  });
});

describe("diagnosisCopy", () => {
  const base = {
    likelyCause: "x",
    impact: "x",
    dataSafety: "no media files were modified",
    recommended: "x",
  };

  it("keeps the client name and rewrites the fixed sentences", () => {
    const copy = diagnosisCopy({
      ...base,
      id: "path-mapping:1",
      problem: "Deluge unraid download path may be unreachable",
    });
    expect(copy.problem).toContain("Deluge unraid");
    expect(copy.recommended).not.toBe("x");
  });

  it("separates rejected credentials from an unreachable service", () => {
    const problem = "Plex (media-server) is unreachable or rejecting requests";
    const rejected = diagnosisCopy({
      ...base,
      id: "integration:1",
      problem,
      likelyCause: "credential rejected — check the API key/token",
    });
    const down = diagnosisCopy({ ...base, id: "integration:1", problem });
    expect(rejected.problem).toContain("Plex");
    expect(rejected.likelyCause).not.toBe(down.likelyCause);
  });

  it("returns an unknown or reworded diagnosis unchanged", () => {
    const other = { ...base, id: "other:1", problem: "p" };
    expect(diagnosisCopy(other)).toBe(other);
    const reworded = { ...base, id: "path-mapping:1", problem: "changed wording" };
    expect(diagnosisCopy(reworded)).toBe(reworded);
  });
});

describe("disabledReasonLabel", () => {
  it("replaces the protocol token and passes other reasons through", () => {
    expect(disabledReasonLabel("SHADOW_OBSERVE denies effectful controls")).not.toContain("SHADOW");
    expect(disabledReasonLabel("Cancellation is already requested")).toBe(
      "Cancellation is already requested"
    );
    expect(disabledReasonLabel(null)).toBeUndefined();
  });
});

describe("wanted reason parts (VI083)", () => {
  it("turns a below-cutoff reason with known qualities into current and target", () => {
    expect(
      wantedReasonParts({
        reasons: ["default: below Bluray-1080p", "uhd: no present file"],
        upgrades: [{ slot: "default", current: "WEBDL-720p", target: "Bluray-1080p" }],
      })
    ).toEqual([
      { kind: "upgrade", slot: "default", current: "WEBDL-720p", target: "Bluray-1080p", score: null },
      { kind: "text", text: wantedReasonLabel("uhd: no present file") },
    ]);
  });
  it("FS122: names the custom-format score beside the upgrade", () => {
    const parts = (currentScore: number, targetScore: number | null) =>
      wantedReasonParts({
        reasons: ["default: below Bluray-1080p"],
        upgrades: [{ slot: "default", current: "HDTV-720p", target: "Bluray-1080p", currentScore, targetScore }],
      });
    expect(parts(20, 100)[0]).toMatchObject({ kind: "upgrade", score: "CF 20 → 100" });
    expect(parts(-5, null)[0]).toMatchObject({ kind: "upgrade", score: "CF -5" });
  });
  it("keeps the sentence when the server did not name the qualities", () => {
    expect(wantedReasonParts({ reasons: ["default: below Bluray-1080p"] })).toEqual([
      { kind: "text", text: wantedReasonLabel("default: below Bluray-1080p") },
    ]);
  });
});
