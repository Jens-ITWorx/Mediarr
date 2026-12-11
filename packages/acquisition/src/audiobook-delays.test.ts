import { randomUUID } from "node:crypto";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { AudiobookRepository, readAudiobookAcquisitionMaterial } from "@mediarr/audiobooks";
import { mintTestCapability } from "@mediarr/effects/testing";
import { createAudiobookDomainMatcher, type DecisionPolicy } from "@mediarr/release-engine";
import {
  AudiobookIntentAdmissionError,
  captureAudiobookIntent,
  type AudiobookIntentWitness,
} from "./audiobook-intent-admission.js";
import { AcquisitionDelays } from "./delays.js";
import { AcquisitionOrchestrator, type OrchestratorDeps } from "./orchestrator.js";
import {
  createAudiobookDelayBinding,
  serializeAudiobookDelayBinding,
} from "./audiobook-delay-binding.js";

const policyFor = (profileId = randomUUID()): DecisionPolicy => ({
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
    torrentDelayMinutes: 60,
    usenetDelayMinutes: 0,
    bypassAboveFormatScore: null,
  },
  audioPolicy: { version: 1, target: { version: 1, tier: "lossy", codec: "aac" } },
});

for (const dialect of await testDialects())
  describe(`Audiobook durable delay [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let db: Db;
    let resourceRef: string;
    let editionId: string;
    let policy: DecisionPolicy;
    let root: string;
    beforeEach(async () => {
      ctx = await dialect.create();
      db = ctx.handle.db;
      const repo = new AudiobookRepository(db);
      const author = await repo.findOrCreateAuthor({ name: "Delay Fixture Author" });
      const work = await repo.findOrCreateWork(author, { title: "Delay Fixture Work" });
      editionId = await repo.createEdition({ workIdentityId: work });
      resourceRef = `audiobook-edition:${editionId}`;
      root = path.resolve("fixture-audio-library");
      policy = policyFor();
      const stamp = new Date().toISOString();
      await db
        .insertInto("quality_profiles")
        .values({
          id: policy.profileId,
          name: "Audio delay fixture profile",
          items: "[]",
          cutoff: "WEBDL-1080p",
          upgrades_allowed: 1,
          quality_groups: null,
          min_format_score: 0,
          cutoff_format_score: null,
          format_scores: "{}",
          size_limits: "{}",
          audio_policy: JSON.stringify(policy.audioPolicy),
          created_at: stamp,
          updated_at: stamp,
        })
        .execute();
    });
    afterEach(async () => ctx.cleanup());

    async function issue(manual = false): Promise<AudiobookIntentWitness | null> {
      return captureAudiobookIntent(db, resourceRef, {
        manual,
        authorize: async () => {},
        resolve: async (trx, ref) => {
          const material = await readAudiobookAcquisitionMaterial(
            trx,
            ref.slice("audiobook-edition:".length)
          );
          return {
            ...material,
            policy,
            fingerprint: `${"a".repeat(64)}`,
            libraryRoot: root,
            target: { resourceRef: ref, domain: "audiobook", title: "Delay Fixture Work" },
            intent: { domain: "audiobook", granularity: "item", title: "Delay Fixture Work" },
            matcher: createAudiobookDomainMatcher(() => ({ ok: true })),
          };
        },
      });
    }

    const defer = (witness: AudiobookIntentWitness | null, nextAt = "2099-01-01T00:00:00.000Z") =>
      new AcquisitionDelays(db).defer(
        { resourceRef },
        policy,
        nextAt,
        "audio-delay-correlation",
        undefined,
        undefined,
        witness ?? undefined
      );

    it("persists an issued automatic binding on the shared ledger", async () => {
      const witness = await issue(false);
      const id = await defer(witness);
      const row = await db
        .selectFrom("acquisition_delays")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(row).toMatchObject({
        resource_ref: resourceRef,
        audiobook_binding: expect.any(String),
        slot_id: null,
        slot_key: null,
        representation_tag: null,
      });
      expect(JSON.parse(row.audiobook_binding!)).toEqual({
        version: 1,
        editionId,
        manual: false,
        materialBindingSha256: witness!.payload.materialBindingSha256,
        libraryRoot: root,
      });
    });

    it("coalesces the same binding without extending its deadline or resetting provenance/retries", async () => {
      const original = await issue(false);
      const id = await defer(original, "2099-01-02T00:00:00.000Z");
      const originalFingerprint = (
        await db
          .selectFrom("acquisition_delays")
          .select("policy_fingerprint")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).policy_fingerprint;
      await db
        .updateTable("acquisition_delays")
        .set({ attempts: 4 })
        .where("id", "=", id)
        .execute();
      policy = { ...policy, delay: { ...policy.delay, torrentDelayMinutes: 90 } };
      const current = await issue(false);
      expect(await defer(current, "2099-01-03T00:00:00.000Z")).toBe(id);
      const row = await db
        .selectFrom("acquisition_delays")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(row).toMatchObject({
        next_at: "2099-01-02T00:00:00.000Z",
        attempts: 4,
        policy_fingerprint: originalFingerprint,
        correlation_id: "audio-delay-correlation",
      });
    });

    it("uses a distinct ledger identity after material drift instead of rebinding old authority", async () => {
      const oldWitness = await issue(false);
      const oldId = await defer(oldWitness);
      await db
        .updateTable("audiobook_editions")
        .set({ publisher: "Changed material" })
        .where("identity_id", "=", editionId)
        .execute();
      const newWitness = await issue(false);
      const newId = await defer(newWitness);
      expect(newId).not.toBe(oldId);
      expect(
        await db
          .selectFrom("acquisition_delays")
          .select(["id", "audiobook_binding", "state"])
          .where("id", "=", oldId)
          .executeTakeFirstOrThrow()
      ).toMatchObject({ id: oldId, state: "pending" });
    });

    it("rejects manual, absent, stale, slotted, and foreign witnesses", async () => {
      await expect(defer(await issue(true))).rejects.toBeInstanceOf(AudiobookIntentAdmissionError);
      await expect(defer(null)).rejects.toBeInstanceOf(AudiobookIntentAdmissionError);
      const stale = await issue(false);
      await db
        .updateTable("audiobook_editions")
        .set({ publisher: "Changed after capture" })
        .where("identity_id", "=", editionId)
        .execute();
      await expect(defer(stale)).rejects.toBeInstanceOf(AudiobookIntentAdmissionError);
      await expect(
        new AcquisitionDelays(db).defer(
          { resourceRef, representationTag: "slot" },
          policy,
          "2099-01-01T00:00:00.000Z",
          "slot",
          undefined,
          undefined,
          (await issue(false)) ?? undefined
        )
      ).rejects.toBeInstanceOf(AudiobookIntentAdmissionError);
      const foreignDbContext = await dialect.create();
      try {
        const foreign = await issue(false);
        await expect(
          new AcquisitionDelays(foreignDbContext.handle.db).defer(
            { resourceRef },
            policy,
            "2099-01-01T00:00:00.000Z",
            "foreign",
            undefined,
            undefined,
            foreign ?? undefined
          )
        ).rejects.toBeInstanceOf(AudiobookIntentAdmissionError);
      } finally {
        await foreignDbContext.cleanup();
      }
    });

    it("validates lease ownership through the borrowed transaction when one is supplied", async () => {
      const id = await defer(await issue(false));
      await db
        .updateTable("acquisition_delays")
        .set({ next_at: "2020-01-01T00:00:00.000Z" })
        .where("id", "=", id)
        .execute();
      let ownership: boolean | undefined;
      await new AcquisitionDelays(db).sweep(async (_row, stillOwned) => {
        await db.transaction().execute(async (trx) => {
          ownership = await stillOwned(trx);
          expect(ownership).toBe(true);
          await trx
            .updateTable("acquisition_delays")
            .set({ state: "cancelled" })
            .where("id", "=", id)
            .execute();
          expect(await stillOwned(trx)).toBe(false);
        });
        return { state: "completed", reason: "fenced test" };
      });
      expect(ownership).toBe(true);
      expect(
        (
          await db
            .selectFrom("acquisition_delays")
            .select("state")
            .where("id", "=", id)
            .executeTakeFirstOrThrow()
        ).state
      ).toBe("cancelled");
    });

    if (dialect.name === "postgres")
      it("refuses a stale RR lease after a competing worker advances its generation", async () => {
        const id = await defer(await issue(false), "2020-01-01T00:00:00.000Z");
        let observed = false;
        await new AcquisitionDelays(db).sweep(async (row, stillOwned) => {
          await db
            .transaction()
            .setIsolationLevel("repeatable read")
            .execute(async (trx) => {
              await trx
                .selectFrom("acquisition_delays")
                .select("generation")
                .where("id", "=", id)
                .execute();
              await db
                .updateTable("acquisition_delays")
                .set({ generation: row.generation + 1 })
                .where("id", "=", id)
                .execute();
              expect(await stillOwned(trx)).toBe(false);
              observed = true;
            });
          return { state: "completed", reason: "stale worker must not settle" };
        });
        expect(observed).toBe(true);
        expect(
          await db
            .selectFrom("acquisition_delays")
            .select(["state", "generation"])
            .where("id", "=", id)
            .executeTakeFirstOrThrow()
        ).toMatchObject({ state: "running", generation: 2 });
      });

    it("never gives manual pending work delayed consent and rejects stale bindings before search", async () => {
      const resolveAudiobookIntent = async (trx: Db, ref: string) => {
        const material = await readAudiobookAcquisitionMaterial(
          trx,
          ref.slice("audiobook-edition:".length)
        );
        return {
          ...material,
          policy,
          fingerprint: "a".repeat(64),
          libraryRoot: root,
          target: { resourceRef: ref, domain: "audiobook", title: "Delay Fixture Work" },
          intent: { domain: "audiobook", granularity: "item", title: "Delay Fixture Work" },
          matcher: createAudiobookDomainMatcher(() => ({ ok: true })),
        };
      };
      const orchestrator = new AcquisitionOrchestrator({
        db,
        libraryRoots: { audiobook: root, movie: root, series: root },
        resolveAudiobookIntent,
        audiobookImportMetadataCapability: async () => mintTestCapability("DB_MUTATE"),
      } as unknown as OrchestratorDeps);
      const delegated = {
        attemptId: null,
        snapshotId: null,
        grabbed: false,
        grabId: null,
        winnerTitle: null,
        reason: "pending",
        pendingUntil: "2099-01-01T00:00:00.000Z",
      };
      const acquire = vi.spyOn(orchestrator, "acquire").mockResolvedValue(delegated);

      await orchestrator.acquireAudiobook(resourceRef, {
        manual: true,
        persistDelay: true,
        authorize: async () => {},
      });
      expect(acquire).toHaveBeenLastCalledWith(
        resourceRef,
        expect.any(Object),
        expect.objectContaining({ persistDelay: false })
      );
      await orchestrator.acquireAudiobook(resourceRef, {
        manual: false,
        authorize: async () => {},
      });
      expect(acquire).toHaveBeenLastCalledWith(
        resourceRef,
        expect.any(Object),
        expect.objectContaining({ persistDelay: true })
      );

      const original = await issue(false);
      const expected = JSON.parse(
        serializeAudiobookDelayBinding(createAudiobookDelayBinding(original!.payload))
      );
      await db
        .updateTable("audiobook_editions")
        .set({ publisher: "Changed before resume" })
        .where("identity_id", "=", editionId)
        .execute();
      acquire.mockClear();
      const stale = await orchestrator.acquireAudiobook(resourceRef, {
        manual: false,
        expectedDelayBinding: expected,
        authorize: async () => {},
      });
      expect(stale.reason).toBe("Audio delayed target binding changed");
      expect(acquire).not.toHaveBeenCalled();
    });
  });
