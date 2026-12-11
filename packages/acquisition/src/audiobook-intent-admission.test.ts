import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso, sql, type Db } from "@mediarr/database";
import { AudiobookRepository, type AudiobookAcquisitionPayload } from "@mediarr/audiobooks";
import { createAudiobookDomainMatcher } from "@mediarr/release-engine";
import {
  AudiobookIntentAdmissionError,
  captureAudiobookIntent,
  assertAudiobookIntentScope,
  withAudiobookIntentAdmission,
  type AudiobookIntentContext,
} from "./audiobook-intent-admission.js";

let ctx: Awaited<ReturnType<typeof createSqliteTestDb>>, db: Db;
let state: AudiobookIntentContext, ref: string, grants: number, failAt: number | null;
const authorize = async (trx: Db) => {
  expect(trx.isTransaction).toBe(true);
  if (++grants === failAt) throw new Error("synthetic authority revoked");
};
const resolve = async (trx: Db) => {
  expect(trx.isTransaction).toBe(true);
  return state;
};
const capture = (manual = true) => captureAudiobookIntent(db, ref, { manual, resolve, authorize });
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
  grants = 0;
  failAt = null;
  const repo = new AudiobookRepository(db);
  const author = await repo.findOrCreateAuthor({ name: "Intent Author" });
  const work = await repo.findOrCreateWork(author, { title: "Intent Work" });
  const editionId = await repo.createEdition({ workIdentityId: work });
  ref = `audiobook-edition:${editionId}`;
  const profileId = randomUUID(),
    stamp = nowIso();
  await db
    .insertInto("quality_profiles")
    .values({
      id: profileId,
      name: "Intent audio profile",
      items: "[]",
      cutoff: "WEBDL-1080p",
      upgrades_allowed: 1,
      quality_groups: null,
      min_format_score: 0,
      cutoff_format_score: null,
      format_scores: "{}",
      size_limits: "{}",
      audio_policy: null,
      created_at: stamp,
      updated_at: stamp,
    })
    .execute();
  state = {
    matcher: createAudiobookDomainMatcher(() => ({ ok: true })),
    editionId,
    qualityProfileId: null,
    materialBindingSha256: "a".repeat(64),
    monitored: true,
    libraryRoot: path.resolve("synthetic-audio-library"),
    fingerprint: "b".repeat(64),
    policy: {
      profileId,
      allowedQualities: [],
      cutoff: "WEBDL-1080p",
      upgradesAllowed: true,
      minFormatScore: 0,
      cutoffFormatScore: null,
      formatScores: {},
      sizeLimits: {},
      minimumSeeders: 1,
      formats: [],
      delay: {
        preferredProtocol: "either",
        torrentDelayMinutes: 0,
        usenetDelayMinutes: 0,
        bypassAboveFormatScore: null,
      },
      audioPolicy: { version: 1, target: { version: 1, tier: "lossy", codec: "aac" } },
    },
    target: { resourceRef: ref, domain: "audiobook", title: "Intent Work" },
    intent: { domain: "audiobook", granularity: "item", title: "Intent Author Intent Work" },
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ctx.cleanup();
});
const write = async (trx: Db) => {
  await trx
    .insertInto("app_settings")
    .values({ key: "test.audiobook.admission", value: "written", updated_at: nowIso() })
    .execute();
  return "admitted";
};
const marker = () =>
  db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", "test.audiobook.admission")
    .execute();

it("issues immutable original scope and admits a current SQL-only callback", async () => {
  const witness = await capture();
  expect(witness).not.toBeNull();
  expect(witness!.payload).toMatchObject({
    editionId: state.editionId,
    manual: true,
    materialBindingSha256: state.materialBindingSha256,
    libraryRoot: state.libraryRoot,
  });
  expect(Object.isFrozen(witness)).toBe(true);
  expect(Object.isFrozen(witness!.policy.delay)).toBe(true);
  expect(await withAudiobookIntentAdmission(db, witness!, write)).toBe("admitted");
  expect(await marker()).toEqual([{ value: "written" }]);
});

it("requires explicit desired-scope verification to capture V2 and preserves its descriptor", async () => {
  state.desiredAssignment = {
    sequence: 1,
    assignmentSha256: "c".repeat(64),
    rootAuthoritySha256: "d".repeat(64),
  };
  expect(await capture()).toBeNull();
  const verifyAudiobookDesiredScope = vi.fn(async (trx: Db) => {
    expect(trx.isTransaction).toBe(true);
    return false;
  });
  const options = { manual: true, resolve, authorize, verifyAudiobookDesiredScope };
  expect(await captureAudiobookIntent(db, ref, options)).toBeNull();
  verifyAudiobookDesiredScope.mockResolvedValue(true);
  const witness = await captureAudiobookIntent(db, ref, options);
  expect(witness?.payload).toMatchObject({
    version: 2,
    desiredAssignment: state.desiredAssignment,
  });
  if (witness?.payload.version !== 2) throw new Error("Expected V2 desired intent");
  expect(Object.isFrozen(witness.payload.desiredAssignment)).toBe(true);
  expect(await withAudiobookIntentAdmission(db, witness!, write)).toBe("admitted");
  expect(verifyAudiobookDesiredScope).toHaveBeenCalled();
});

it.each(["callback-refused", "descriptor-drift", "post-write-refusal"] as const)(
  "holds V2 admission on %s and rolls back the durable write",
  async (mode) => {
    state.desiredAssignment = {
      sequence: 1,
      assignmentSha256: "c".repeat(64),
      rootAuthoritySha256: "d".repeat(64),
    };
    const verifyAudiobookDesiredScope = vi.fn(async () => true);
    const witness = await captureAudiobookIntent(db, ref, {
      manual: true,
      resolve,
      authorize,
      verifyAudiobookDesiredScope,
    });
    expect(witness?.payload.version).toBe(2);
    if (mode === "callback-refused") verifyAudiobookDesiredScope.mockResolvedValue(false);
    if (mode === "descriptor-drift") state.desiredAssignment.sequence++;
    await expect(
      withAudiobookIntentAdmission(db, witness!, async (trx) => {
        await write(trx);
        if (mode === "post-write-refusal") verifyAudiobookDesiredScope.mockResolvedValue(false);
      })
    ).rejects.toBeInstanceOf(AudiobookIntentAdmissionError);
    expect(await marker()).toEqual([]);
  }
);

it("keeps new admission resolutions current rather than requesting historical import semantics", async () => {
  const resolver = vi.fn(async (trx: Db, _ref: string, _original?: AudiobookAcquisitionPayload) =>
    resolve(trx)
  );
  const witness = await captureAudiobookIntent(db, ref, {
    manual: true,
    resolve: resolver,
    authorize,
  });
  expect(witness?.payload.version).toBe(1);
  expect(witness!.payload).not.toHaveProperty("desiredAssignment");
  expect(resolver.mock.calls[0]).toHaveLength(2);
  expect(resolver.mock.calls[1]).toHaveLength(2);
  await withAudiobookIntentAdmission(db, witness!, write);
  expect(resolver.mock.calls.at(-1)).toHaveLength(2);
});
it.each([true, false])(
  "refuses a legacy review after a desired assignment appears (manual %s)",
  async (manual) => {
    const legacy = state;
    const resolver = async (trx: Db, _ref: string, original?: AudiobookAcquisitionPayload) =>
      original?.version === 1 ? legacy : resolve(trx);
    const witness = await captureAudiobookIntent(db, ref, {
      manual,
      resolve: resolver,
      authorize,
      verifyAudiobookDesiredScope: async () => true,
    });
    expect(witness?.payload.version).toBe(1);
    state = {
      ...state,
      fingerprint: "e".repeat(64),
      desiredAssignment: {
        sequence: 1,
        assignmentSha256: "c".repeat(64),
        rootAuthoritySha256: "d".repeat(64),
      },
    };
    await expect(withAudiobookIntentAdmission(db, witness!, write)).rejects.toBeInstanceOf(
      AudiobookIntentAdmissionError
    );
    expect(await marker()).toEqual([]);
  }
);
it("refuses copied or cross-database issuer evidence before its callback", async () => {
  const witness = await capture();
  const callback = vi.fn(write);
  await expect(withAudiobookIntentAdmission(db, { ...witness! }, callback)).rejects.toBeInstanceOf(
    AudiobookIntentAdmissionError
  );
  const other = await createSqliteTestDb();
  try {
    expect(() => assertAudiobookIntentScope(other.handle.db, witness!, ref)).toThrow(
      AudiobookIntentAdmissionError
    );
    await expect(
      withAudiobookIntentAdmission(other.handle.db, witness!, callback)
    ).rejects.toBeInstanceOf(AudiobookIntentAdmissionError);
  } finally {
    await other.cleanup();
  }
  expect(callback).not.toHaveBeenCalled();
});
it.each(["material", "policy", "profile", "root", "fingerprint", "target"] as const)(
  "refuses stale %s before or after a durable write",
  async (field) => {
    const witness = await capture();
    await expect(
      withAudiobookIntentAdmission(db, witness!, async (trx) => {
        await write(trx);
        if (field === "material") state.materialBindingSha256 = "c".repeat(64);
        if (field === "policy") state.policy.minFormatScore = 5;
        if (field === "profile") state.qualityProfileId = randomUUID();
        if (field === "root") state.libraryRoot = path.resolve("different-audio-library");
        if (field === "fingerprint") state.fingerprint = "d".repeat(64);
        if (field === "target") state.target.resourceRef = `audiobook-edition:${randomUUID()}`;
      })
    ).rejects.toBeInstanceOf(AudiobookIntentAdmissionError);
    expect(await marker()).toEqual([]);
    expect(witness!.policy.minFormatScore).toBe(0);
  }
);
it.each([1, 2])("rolls back when authority is revoked at admission grant %s", async (at) => {
  const witness = await capture();
  grants = 0;
  failAt = at;
  await expect(withAudiobookIntentAdmission(db, witness!, write)).rejects.toThrow(
    "synthetic authority revoked"
  );
  expect(await marker()).toEqual([]);
});
it("permits explicit manual intent on an unmonitored Edition but refuses automatic intent", async () => {
  state.monitored = false;
  expect(await capture(false)).toBeNull();
  expect(await capture(true)).not.toBeNull();
});
it("holds automatic intent if monitoring closes after capture", async () => {
  const witness = await capture(false);
  state.monitored = false;
  await expect(withAudiobookIntentAdmission(db, witness!, write)).rejects.toBeInstanceOf(
    AudiobookIntentAdmissionError
  );
  expect(await marker()).toEqual([]);
});
it.each(["representation", "legacy-job"] as const)(
  "refuses existing %s materialization both at capture and admission",
  async (history) => {
    const witness = await capture();
    if (history === "representation")
      await new AudiobookRepository(db).createRepresentation({
        editionIdentityId: state.editionId,
        kind: "single-file",
        source: "acquired",
      });
    else
      await sql`insert into jobs (id,type,payload,status,priority,attempt,max_attempts,backoff_base_ms,run_at,queued_at,cancel_requested,correlation_id)
    values (${randomUUID()},'audiobooks.import',${JSON.stringify({ editionId: state.editionId })},'queued',0,0,3,1000,${nowIso()},${nowIso()},0,${randomUUID()})`.execute(
        db
      );
    expect(await capture()).toBeNull();
    await expect(withAudiobookIntentAdmission(db, witness!, write)).rejects.toBeInstanceOf(
      AudiobookIntentAdmissionError
    );
    expect(await marker()).toEqual([]);
  }
);
it("refuses missing audio policy and noncanonical scopes before the callback", async () => {
  const callback = vi.fn(resolve);
  await expect(
    captureAudiobookIntent(db, "book-edition:unissued", {
      manual: true,
      resolve: callback,
      authorize,
    })
  ).rejects.toBeInstanceOf(AudiobookIntentAdmissionError);
  expect(callback).not.toHaveBeenCalled();
  delete state.policy.audioPolicy;
  expect(await capture()).toBeNull();
});

it.each(["missing", "video", "missing-policy-hook"] as const)(
  "refuses a %s domain matcher instead of inheriting video decisions",
  async (mode) => {
    if (mode === "missing") Object.assign(state, { matcher: undefined });
    else if (mode === "video") state.matcher = { ...state.matcher!, nonVideo: false };
    else {
      const { evaluateDomainPolicy: _hook, ...matcher } = state.matcher!;
      state.matcher = matcher;
    }
    expect(await capture()).toBeNull();
  }
);
