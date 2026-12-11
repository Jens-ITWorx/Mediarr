import { describe, expect, it } from "vitest";
import {
  parseMusicMetadataRefresh,
  parseMusicMetadataProposal,
  parseMusicMetadataQueueAck,
  parseMusicMetadataApplyAck,
  musicMetadataProposalCurrent,
  sameMusicMetadataReview,
  musicMetadataRefreshPath,
  musicMetadataCandidateFields,
} from "./refresh-music-metadata.js";

const albumId = "11111111-1111-4111-8111-111111111111";
const jobId = "22222222-2222-4222-8222-222222222222";
const revision = "a".repeat(64);
const receivedAt = "2026-10-10T12:00:00.000Z";
const field = (
  name: "title" | "year" | "firstReleaseDate",
  value: string | number | null,
  locked = false
) => ({
  field: name,
  value,
  sourceProvider: locked ? "manual" : "musicbrainz",
  sourceId: null as string | null,
  fetchedAt: receivedAt,
  confidence: 0.97,
  locked,
  stale: false,
});
function snapshot() {
  return {
    identityId: albumId,
    domain: "album",
    title: "Existing",
    year: 2001,
    firstReleaseDate: null as string | null,
    revision,
    fields: {
      title: field("title", "Existing"),
      year: field("year", 2001),
      firstReleaseDate: null as ReturnType<typeof field> | null,
    },
  };
}
function base() {
  return {
    albumId,
    provider: "musicbrainz",
    releaseGroupMbid: jobId,
    revision,
    metadata: snapshot(),
    access: { canFetch: true, reason: null },
  };
}
function review() {
  return {
    albumId,
    jobId,
    revision,
    status: "succeeded",
    provider: "musicbrainz",
    receivedAt,
    metadata: snapshot(),
    proposal: { title: "Fetched", year: 2002, confidence: 0.97 },
    access: { canApply: true, reason: null },
  };
}
function acknowledgement() {
  return {
    albumId,
    jobId,
    status: "applied",
    applied: ["title", "year"],
    candidates: [] as string[],
    metadata: {
      ...snapshot(),
      title: "Fetched",
      year: 2002,
      revision: "b".repeat(64),
      fields: {
        title: { ...field("title", "Fetched"), sourceId: jobId },
        year: { ...field("year", 2002), sourceId: jobId },
        firstReleaseDate: null as ReturnType<typeof field> | null,
      },
    },
  };
}

describe("Music metadata refresh parsing", () => {
  it("accepts suppressed terminal feedback without proposal or apply authority", () => {
    const raw = {
      ...review(),
      status: "suppressed",
      proposal: null,
      receivedAt: null,
      access: { canApply: false, reason: "Metadata fetch was suppressed; start a new review" },
    };
    const parsed = parseMusicMetadataProposal(raw, albumId, jobId);
    expect(parsed.status).toBe("suppressed");
    expect(musicMetadataProposalCurrent(parsed)).toBe(false);
    for (const invalid of [
      { ...raw, proposal: review().proposal },
      { ...raw, receivedAt },
      { ...raw, access: { canApply: true, reason: null } },
      { ...raw, access: { canApply: false, reason: null } },
      { ...raw, skipped: "/private" },
      { ...raw, jobId: albumId },
    ])
      expect(() => parseMusicMetadataProposal(invalid, albumId, jobId)).toThrow();
  });
  it.each([null, 2002])(
    "rejects incoherent canonical date/year %s in base, proposal and ack",
    (year) => {
      const metadata = { ...snapshot(), year, firstReleaseDate: "2001-02" };
      expect(() => parseMusicMetadataRefresh({ ...base(), metadata }, albumId)).toThrow();
      expect(() => parseMusicMetadataProposal({ ...review(), metadata }, albumId, jobId)).toThrow();
      expect(() =>
        parseMusicMetadataApplyAck(
          { ...acknowledgement(), metadata },
          parseMusicMetadataProposal(review(), albumId, jobId)
        )
      ).toThrow();
    }
  );
  it.each(["2001", "2001-02", "2001-02-28"])(
    "rejects a supplied proposal date %s contradicting its supplied year",
    (firstReleaseDate) => {
      expect(() =>
        parseMusicMetadataProposal(
          { ...review(), proposal: { ...review().proposal, firstReleaseDate } },
          albumId,
          jobId
        )
      ).toThrow();
    }
  );
  it("accepts exact base scope and no editor access inside metadata", () => {
    expect(parseMusicMetadataRefresh(base(), albumId).access.canFetch).toBe(true);
    expect(musicMetadataRefreshPath(albumId)).toContain(albumId);
    expect(() => musicMetadataRefreshPath("../other")).toThrow();
    expect(() => parseMusicMetadataRefresh(base(), jobId)).toThrow();
    expect(() =>
      parseMusicMetadataRefresh(
        { ...base(), metadata: { ...snapshot(), access: { canEdit: true } } },
        albumId
      )
    ).toThrow();
  });
  it.each([
    null,
    {},
    { ...base(), revision: "bad" },
    { ...base(), provider: "other" },
    { ...base(), releaseGroupMbid: null },
    { ...base(), payload: "private" },
    { ...base(), metadata: { ...snapshot(), title: "x".repeat(1001) } },
    { ...base(), metadata: { ...snapshot(), title: "bad\nvalue" } },
    { ...base(), metadata: { ...snapshot(), year: 10000 } },
  ])("rejects malformed or overbound base", (raw) => {
    expect(() => parseMusicMetadataRefresh(raw, albumId)).toThrow();
  });
  it.each(["queued", "running", "failed", "cancelled"])(
    "accepts non-proposal status %s only without proposal",
    (status) => {
      const raw = {
        ...review(),
        status,
        proposal: null,
        receivedAt: null,
        access: { canApply: false, reason: "Not ready" },
      };
      expect(parseMusicMetadataProposal(raw, albumId, jobId).proposal).toBeNull();
      expect(() =>
        parseMusicMetadataProposal({ ...raw, proposal: review().proposal }, albumId, jobId)
      ).toThrow();
    }
  );
  it("rejects wrong scope, invalid dates/confidence and invented apply access", () => {
    for (const raw of [
      { ...review(), jobId: albumId },
      { ...review(), receivedAt: "invalid" },
      { ...review(), proposal: { ...review().proposal, confidence: 2 } },
      { ...review(), status: "applied" },
      { ...review(), metadata: { ...snapshot(), identityId: jobId } },
    ])
      expect(() => parseMusicMetadataProposal(raw, albumId, jobId)).toThrow();
  });
  it("binds review to canonical/provenance/access and ignores wire key order", () => {
    const first = parseMusicMetadataProposal(review(), albumId, jobId);
    const reordered = parseMusicMetadataProposal(
      Object.fromEntries(Object.entries(review()).reverse()),
      albumId,
      jobId
    );
    expect(sameMusicMetadataReview(first, reordered)).toBe(true);
    for (const raw of [
      { ...review(), revision: "c".repeat(64) },
      {
        ...review(),
        metadata: {
          ...snapshot(),
          fields: {
            ...snapshot().fields,
            title: { ...field("title", "Existing"), sourceId: "changed" },
          },
        },
      },
      { ...review(), access: { canApply: false, reason: "Observe" } },
    ])
      expect(sameMusicMetadataReview(first, parseMusicMetadataProposal(raw, albumId, jobId))).toBe(
        false
      );
  });
  it("expires after fifteen minutes and refuses future or revoked reviews", () => {
    const view = parseMusicMetadataProposal(review(), albumId, jobId),
      now = Date.parse(receivedAt);
    expect(musicMetadataProposalCurrent(view, now + 900000)).toBe(true);
    expect(musicMetadataProposalCurrent(view, now + 900001)).toBe(false);
    expect(musicMetadataProposalCurrent(view, now - 30001)).toBe(false);
    expect(
      musicMetadataProposalCurrent({ ...view, access: { canApply: false, reason: "Revoked" } }, now)
    ).toBe(false);
  });
  it("acknowledges only an exact queued job", () => {
    const raw = { albumId, jobId, status: "queued", disposition: "reused" };
    expect(parseMusicMetadataQueueAck(raw, albumId).jobId).toBe(jobId);
    for (const bad of [
      { ...raw, status: "succeeded" },
      { ...raw, jobId: "bad" },
      { ...raw, albumId: jobId },
      { ...raw, payload: {} },
    ])
      expect(() => parseMusicMetadataQueueAck(bad, albumId)).toThrow();
  });
  it("proves applied canonical values", () => {
    const view = parseMusicMetadataProposal(review(), albumId, jobId);
    expect(parseMusicMetadataApplyAck(acknowledgement(), view).applied).toEqual(["title", "year"]);
    for (const bad of [
      { ...acknowledgement(), applied: ["title"] },
      { ...acknowledgement(), candidates: ["year"] },
      { ...acknowledgement(), metadata: snapshot() },
      { ...acknowledgement(), status: "queued" },
    ])
      expect(() => parseMusicMetadataApplyAck(bad, view)).toThrow();
    const restamped = acknowledgement();
    restamped.metadata.fields.title.fetchedAt = "2026-10-10T12:01:00.000Z";
    expect(() => parseMusicMetadataApplyAck(restamped, view)).toThrow();
  });
  it.each(["title", "year"] as const)(
    "rejects a candidate outcome for reviewed unlocked %s",
    (name) => {
      const view = parseMusicMetadataProposal(review(), albumId, jobId);
      const ack = acknowledgement();
      ack.applied = ack.applied.filter((field) => field !== name);
      ack.candidates = [name];
      const raw = {
        ...ack,
        metadata: {
          ...ack.metadata,
          [name]: view.metadata[name],
          fields: { ...ack.metadata.fields, [name]: view.metadata.fields[name] },
        },
      };
      expect(() => parseMusicMetadataApplyAck(raw, view)).toThrow("Unexpected field outcome");
    }
  );
  it.each(["stale", "missing-source", "invalid-source"])(
    "rejects unproven applied provenance: %s",
    (kind) => {
      const view = parseMusicMetadataProposal(review(), albumId, jobId);
      const ack = acknowledgement();
      const raw = {
        ...ack,
        metadata: {
          ...ack.metadata,
          fields: {
            ...ack.metadata.fields,
            title: {
              ...ack.metadata.fields.title,
              sourceId:
                kind === "missing-source" ? null : kind === "invalid-source" ? "invalid" : jobId,
              stale: kind === "stale",
            },
          },
        },
      };
      expect(() => parseMusicMetadataApplyAck(raw, view)).toThrow();
    }
  );
  it("keeps missing provider year exactly and preserves locked candidates", () => {
    const raw = {
      ...review(),
      proposal: { title: "Fetched", confidence: 0.97 },
      metadata: {
        ...snapshot(),
        fields: { ...snapshot().fields, title: field("title", "Existing", true) },
      },
    };
    const view = parseMusicMetadataProposal(raw, albumId, jobId);
    const ack = {
      albumId,
      jobId,
      status: "applied",
      applied: [],
      candidates: ["title"],
      metadata: raw.metadata,
    };
    expect(parseMusicMetadataApplyAck(ack, view).metadata.year).toBe(2001);
    expect(() =>
      parseMusicMetadataApplyAck({ ...ack, metadata: { ...raw.metadata, year: null } }, view)
    ).toThrow();
    expect(() =>
      parseMusicMetadataApplyAck({ ...ack, applied: ["title"], candidates: [] }, view)
    ).toThrow();
  });
  it.each(["2002", "2002-02", "2002-02-28"])(
    "applies precise provider date %s with complete proof",
    (firstReleaseDate) => {
      const view = parseMusicMetadataProposal(
        { ...review(), proposal: { ...review().proposal, firstReleaseDate } },
        albumId,
        jobId
      );
      const ack = acknowledgement();
      ack.applied.push("firstReleaseDate");
      ack.metadata.firstReleaseDate = firstReleaseDate;
      ack.metadata.fields.firstReleaseDate = {
        ...field("firstReleaseDate", firstReleaseDate),
        sourceId: jobId,
      };
      expect(parseMusicMetadataApplyAck(ack, view).metadata.firstReleaseDate).toBe(
        firstReleaseDate
      );
      for (const patch of [
        { stale: true },
        { locked: true },
        { sourceProvider: "manual" },
        { confidence: 0.5 },
        { fetchedAt: "2026-10-10T12:01:00.000Z" },
        { value: "2002-01-01" },
      ]) {
        expect(() =>
          parseMusicMetadataApplyAck(
            {
              ...ack,
              metadata: {
                ...ack.metadata,
                fields: {
                  ...ack.metadata.fields,
                  firstReleaseDate: { ...ack.metadata.fields.firstReleaseDate, ...patch },
                },
              },
            },
            view
          )
        ).toThrow();
      }
      expect(() =>
        parseMusicMetadataApplyAck({ ...ack, applied: ["title", "year"] }, view)
      ).toThrow();
    }
  );
  it.each([
    "2002-02-29",
    "1900-02-29",
    "0000",
    "2002-13",
    "2002-04-31",
    "2002-2",
    "2002-01-01T00:00:00Z",
    null,
    "",
  ])("rejects invalid supplied provider date %s", (firstReleaseDate) => {
    expect(() =>
      parseMusicMetadataProposal(
        { ...review(), proposal: { ...review().proposal, firstReleaseDate } },
        albumId,
        jobId
      )
    ).toThrow();
    if (firstReleaseDate !== null)
      expect(() =>
        parseMusicMetadataRefresh(
          { ...base(), metadata: { ...snapshot(), firstReleaseDate } },
          albumId
        )
      ).toThrow();
  });
  it("requires nullable canonical date and date field, and detects stale date review", () => {
    for (const metadata of [
      { ...snapshot(), firstReleaseDate: undefined },
      { ...snapshot(), fields: { title: field("title", "Existing"), year: field("year", 2001) } },
    ]) {
      expect(() => parseMusicMetadataRefresh({ ...base(), metadata }, albumId)).toThrow();
    }
    const raw = {
      ...review(),
      metadata: {
        ...snapshot(),
        firstReleaseDate: "2001-02",
        fields: { ...snapshot().fields, firstReleaseDate: field("firstReleaseDate", "2001-02") },
      },
    };
    const parsed = parseMusicMetadataProposal(raw, albumId, jobId);
    for (const metadata of [
      { ...raw.metadata, firstReleaseDate: "2001" },
      {
        ...raw.metadata,
        fields: {
          ...raw.metadata.fields,
          firstReleaseDate: { ...raw.metadata.fields.firstReleaseDate, sourceId: "changed" },
        },
      },
    ]) {
      expect(
        sameMusicMetadataReview(
          parsed,
          parseMusicMetadataProposal({ ...raw, metadata }, albumId, jobId)
        )
      ).toBe(false);
    }
  });
  it.each([
    {
      year: 2001,
      firstReleaseDate: "2001",
      yearLocked: true,
      dateLocked: false,
      supplied: { year: 2002, firstReleaseDate: "2002-03" },
      candidates: ["year", "firstReleaseDate"],
    },
    {
      year: 2001,
      firstReleaseDate: "2001-02",
      yearLocked: false,
      dateLocked: true,
      supplied: { year: 2002, firstReleaseDate: "2002" },
      candidates: ["year", "firstReleaseDate"],
    },
    {
      year: 2001,
      firstReleaseDate: "2001-02",
      yearLocked: false,
      dateLocked: false,
      supplied: { year: 2002 },
      candidates: ["year"],
    },
    {
      year: 2001,
      firstReleaseDate: null,
      yearLocked: false,
      dateLocked: false,
      supplied: { firstReleaseDate: "2002" },
      candidates: ["firstReleaseDate"],
    },
    {
      year: null,
      firstReleaseDate: null,
      yearLocked: false,
      dateLocked: false,
      supplied: { firstReleaseDate: "2002" },
      candidates: ["firstReleaseDate"],
    },
    {
      year: 2001,
      firstReleaseDate: "2001-02",
      yearLocked: false,
      dateLocked: false,
      supplied: { firstReleaseDate: "2003" },
      candidates: ["firstReleaseDate"],
    },
  ])(
    "proves retained coherence candidates after locks %j",
    ({ year, firstReleaseDate, yearLocked, dateLocked, supplied, candidates }) => {
      const metadata = {
        ...snapshot(),
        year,
        firstReleaseDate,
        fields: {
          ...snapshot().fields,
          year: field("year", year, yearLocked),
          firstReleaseDate: field("firstReleaseDate", firstReleaseDate, dateLocked),
        },
      };
      const view = parseMusicMetadataProposal(
        { ...review(), metadata, proposal: { title: "Fetched", confidence: 0.97, ...supplied } },
        albumId,
        jobId
      );
      expect(musicMetadataCandidateFields(view.metadata, view.proposal!)).toEqual(candidates);
      const ack = {
        ...acknowledgement(),
        applied: ["title"],
        candidates,
        metadata: {
          ...metadata,
          title: "Fetched",
          fields: { ...metadata.fields, title: { ...field("title", "Fetched"), sourceId: jobId } },
        },
      };
      expect(parseMusicMetadataApplyAck(ack, view).candidates).toEqual(candidates);
      expect(() =>
        parseMusicMetadataApplyAck(
          { ...ack, applied: ["title", candidates[0]], candidates: candidates.slice(1) },
          view
        )
      ).toThrow("Unexpected field outcome");
    }
  );
  it("keeps an unsupplied date and its provenance exactly in old title/year proposals", () => {
    const metadata = {
      ...snapshot(),
      firstReleaseDate: "2001-02",
      fields: {
        ...snapshot().fields,
        firstReleaseDate: field("firstReleaseDate", "2001-02", true),
      },
    };
    const view = parseMusicMetadataProposal(
      { ...review(), metadata, proposal: { title: "Fetched", confidence: 0.97 } },
      albumId,
      jobId
    );
    const ack = {
      ...acknowledgement(),
      applied: ["title"],
      metadata: {
        ...metadata,
        title: "Fetched",
        fields: { ...metadata.fields, title: { ...field("title", "Fetched"), sourceId: jobId } },
      },
    };
    expect(parseMusicMetadataApplyAck(ack, view).metadata.firstReleaseDate).toBe("2001-02");
    expect(() =>
      parseMusicMetadataApplyAck(
        { ...ack, metadata: { ...ack.metadata, firstReleaseDate: null } },
        view
      )
    ).toThrow();
    expect(() =>
      parseMusicMetadataApplyAck(
        {
          ...ack,
          metadata: {
            ...ack.metadata,
            fields: {
              ...ack.metadata.fields,
              firstReleaseDate: { ...metadata.fields.firstReleaseDate, sourceId: "changed" },
            },
          },
        },
        view
      )
    ).toThrow();
  });
  it.each(["year", "firstReleaseDate"] as const)(
    "applies the other coherent temporal field when %s is locked",
    (locked) => {
      const date = "2001-02";
      const metadata = {
        ...snapshot(),
        firstReleaseDate: date,
        fields: {
          ...snapshot().fields,
          year: field("year", 2001, locked === "year"),
          firstReleaseDate: field("firstReleaseDate", date, locked === "firstReleaseDate"),
        },
      };
      const proposal = {
        title: "Fetched",
        year: 2001,
        firstReleaseDate: "2001-03",
        confidence: 0.97,
      };
      const view = parseMusicMetadataProposal({ ...review(), metadata, proposal }, albumId, jobId);
      expect(musicMetadataCandidateFields(view.metadata, view.proposal!)).toEqual([locked]);
      const other = locked === "year" ? "firstReleaseDate" : "year";
      const ack = {
        ...acknowledgement(),
        applied: ["title", other],
        candidates: [locked],
        metadata: {
          ...metadata,
          title: "Fetched",
          [other]: proposal[other],
          fields: {
            ...metadata.fields,
            title: { ...field("title", "Fetched"), sourceId: jobId },
            [other]: { ...field(other, proposal[other]), sourceId: jobId },
          },
        },
      };
      expect(parseMusicMetadataApplyAck(ack, view).applied).toEqual(["title", other]);
    }
  );
  it("applies a supplied date without resending its matching canonical year", () => {
    const view = parseMusicMetadataProposal(
      {
        ...review(),
        proposal: { title: "Fetched", firstReleaseDate: "2001-02", confidence: 0.97 },
      },
      albumId,
      jobId
    );
    const ack = {
      ...acknowledgement(),
      applied: ["title", "firstReleaseDate"],
      metadata: {
        ...snapshot(),
        title: "Fetched",
        firstReleaseDate: "2001-02",
        fields: {
          ...snapshot().fields,
          title: { ...field("title", "Fetched"), sourceId: jobId },
          firstReleaseDate: { ...field("firstReleaseDate", "2001-02"), sourceId: jobId },
        },
      },
    };
    expect(parseMusicMetadataApplyAck(ack, view).metadata.year).toBe(2001);
  });
});
