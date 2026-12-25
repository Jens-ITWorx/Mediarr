import { createHash } from "node:crypto";
import { DomainBehaviorRegistry, getDomain } from "@mediarr/domain";
import { registerPrivacyCorrelation } from "@mediarr/jobs";
import { ComicRepository } from "@mediarr/comics";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { normalizeBookFormat } from "./domain-target-handlers.js";
import {
  assertBookIsbnIntentScope,
  BookIsbnIntentAdmissionError,
} from "./book-isbn-intent-admission.js";
import { assertAudiobookIntentScope } from "./audiobook-intent-admission.js";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Db } from "@mediarr/database";
import { BookMonitoringService } from "@mediarr/books";
import { requireAudiobookMetadata } from "@mediarr/audiobooks";
import { captureBookIsbnIntent, type BookIsbnIntentWitness } from "./book-isbn-intent-admission.js";
import {
  captureAudiobookIntent as captureAudioIntent,
  withAudiobookIntentAdmission,
  AudiobookIntentAdmissionError,
  type AudiobookIntentWitness,
} from "./audiobook-intent-admission.js";
import {
  matchesAudiobookDelayBinding,
  type AudiobookDelayBinding,
} from "./audiobook-delay-binding.js";
import type { OrchestratorDeps, AcquisitionOrchestrator, AcquireResult } from "./orchestrator.js";
import { albumIdOf } from "./music-album.js";

type AcquireOptions = NonNullable<Parameters<AcquisitionOrchestrator["acquire"]>[2]>;
type DurableSlot = NonNullable<Parameters<AcquisitionOrchestrator["grab"]>[6]>;
interface Witnesses {
  bookIntent: BookIsbnIntentWitness | undefined;
  audioIntent: AudiobookIntentWitness | undefined;
}
interface AcquireAdmission extends Witnesses {
  options: AcquireOptions;
  denied: AcquireResult | null;
}
interface GrabAdmission extends Witnesses {
  denied: boolean;
}
interface AdmissionPorts {
  acquire: (
    resourceRef: string,
    policy: DecisionPolicy,
    options: AcquireOptions,
    correlationId: string
  ) => Promise<AcquireAdmission>;
  grab: (
    resourceRef: string,
    representationTag: string | null | undefined,
    durableSlot: DurableSlot
  ) => GrabAdmission;
  checkGrab: (resourceRef: string) => Promise<boolean>;
  category: (resourceRef: string) => string;
}

/** Opaque issuance and AsyncLocalStorage stay with the owning aggregate adapter. */
export class AcquisitionIntentAdapters {
  readonly #registry = new DomainBehaviorRegistry<AdmissionPorts>();
  readonly #bookIntent = new AsyncLocalStorage<BookIsbnIntentWitness>();
  readonly #audiobookIntent = new AsyncLocalStorage<AudiobookIntentWitness>();
  constructor(
    private readonly deps: OrchestratorDeps,
    private readonly acquire: AcquisitionOrchestrator["acquire"]
  ) {
    const commonAcquire: AdmissionPorts["acquire"] = async (_ref, _policy, options) => ({
      options,
      denied: null,
      bookIntent: undefined,
      audioIntent: undefined,
    });
    const commonGrab: AdmissionPorts["grab"] = () => ({
      denied: false,
      bookIntent: undefined,
      audioIntent: undefined,
    });
    const checkGrab: AdmissionPorts["checkGrab"] = async () => true;
    const category = (ref: string) => ref.slice(0, ref.indexOf(":"));
    this.#registry.register({
      declaration: getDomain("movie"),
      resourceKinds: ["movie"],
      ports: { acquire: commonAcquire, grab: commonGrab, checkGrab, category: () => "movie" },
    });
    this.#registry.register({
      declaration: getDomain("series"),
      resourceKinds: ["episode", "season", "seasons", "series"],
      ports: { acquire: commonAcquire, grab: commonGrab, checkGrab, category: () => "series" },
    });
    this.#registry.register({
      declaration: getDomain("comic"),
      resourceKinds: ["comic-issue", "comic-volume"],
      ports: {
        acquire: commonAcquire,
        grab: commonGrab,
        checkGrab: (ref) => this.comicStillWanted(ref),
        category,
      },
    });
    this.#registry.register({
      declaration: getDomain("adult"),
      resourceKinds: ["adult-scene", "adult-movie"],
      ports: {
        acquire: async (ref, policy, options, correlationId) => {
          await registerPrivacyCorrelation(this.deps.db, correlationId, "adult");
          return commonAcquire(ref, policy, options, correlationId);
        },
        grab: commonGrab,
        checkGrab,
        category: () => "adult",
      },
    });
    this.#registry.register({
      declaration: getDomain("music"),
      resourceKinds: ["album"],
      ports: {
        acquire: commonAcquire,
        grab: commonGrab,
        // re-read right before dispatch: an album completed or unmonitored mid-search is not sent
        checkGrab: (ref) => this.albumStillWanted(ref),
        category: () => "music",
      },
    });
    this.#registry.register({
      declaration: getDomain("audiobook"),
      resourceKinds: ["audiobook-edition"],
      ports: {
        acquire: (ref, policy, options) => this.audioAcquireAdmission(ref, policy, options),
        grab: (...args) => this.audioGrabAdmission(...args),
        checkGrab,
        category: () => "audiobook",
      },
    });
    this.#registry.register({
      declaration: getDomain("book"),
      resourceKinds: ["book-work", "book-edition"],
      ports: {
        acquire: (ref, _policy, options) => this.bookAcquireAdmission(ref, options),
        grab: (...args) => this.bookGrabAdmission(...args),
        checkGrab,
        category,
      },
    });
  }
  currentAudio() {
    return this.#audiobookIntent.getStore();
  }
  currentBook() {
    return this.#bookIntent.getStore();
  }
  bookDenied(): AcquireResult {
    return {
      attemptId: null,
      snapshotId: null,
      grabbed: false,
      grabId: null,
      winnerTitle: null,
      reason: "Book target or current acquisition policy changed or is unavailable",
    };
  }
  audioDenied(): AcquireResult {
    return {
      attemptId: null,
      snapshotId: null,
      grabbed: false,
      grabId: null,
      winnerTitle: null,
      reason: "Audiobook target or current acquisition authority changed or is unavailable",
    };
  }
  async captureAudiobookIntent(
    resourceRef: string,
    manual: boolean,
    authorize: (transaction: Db) => Promise<void>
  ) {
    const resolve = this.deps.resolveAudiobookIntent;
    const authorizeMetadata = this.deps.audiobookImportMetadataCapability;
    if (!resolve || !authorizeMetadata) return null;
    return captureAudioIntent(this.deps.db, resourceRef, {
      manual,
      resolve: async (trx, ref) => {
        const root = this.deps.libraryRoots.audiobook;
        if (!root || !path.isAbsolute(root)) return null;
        const context = await resolve(trx, ref);
        return context?.desiredAssignment !== undefined || context?.libraryRoot === root
          ? context
          : null;
      },
      ...(this.deps.verifyAudiobookDesiredScope
        ? { verifyAudiobookDesiredScope: this.deps.verifyAudiobookDesiredScope }
        : {}),
      authorize: async (trx) => {
        await authorize(trx);
        await requireAudiobookMetadata(authorizeMetadata, trx);
        await authorize(trx);
      },
    });
  }
  async acquireAudiobook(
    resourceRef: string,
    options: {
      manual: boolean;
      authorize: (transaction: Db) => Promise<void>;
      trigger?: "interactive" | "campaign" | "rss" | "auto";
      correlationId?: string;
      persistDelay?: boolean;
      expectedDelayBinding?: AudiobookDelayBinding;
      /** The owning job's abort signal; the indexer search observes it. */
      signal?: AbortSignal;
    }
  ): Promise<AcquireResult> {
    const witness = await this.captureAudiobookIntent(
      resourceRef,
      options.manual,
      options.authorize
    );
    if (!witness) return this.audioDenied();
    if (
      options.expectedDelayBinding &&
      (options.manual ||
        !matchesAudiobookDelayBinding(options.expectedDelayBinding, witness.payload))
    )
      return {
        ...this.audioDenied(),
        reason: "Audio delayed target binding changed",
      };
    const current = async () => {
      try {
        await withAudiobookIntentAdmission(this.deps.db, witness, async () => undefined);
        return true;
      } catch (error) {
        if (
          error instanceof AudiobookIntentAdmissionError ||
          (error !== null &&
            typeof error === "object" &&
            "code" in error &&
            (error.code === "FORBIDDEN" || error.code === "CONFLICT"))
        )
          return false;
        throw error;
      }
    };
    return this.#audiobookIntent.run(witness, () =>
      this.acquire(resourceRef, witness.policy, {
        ...(options.trigger ? { trigger: options.trigger } : {}),
        ...(options.correlationId ? { correlationId: options.correlationId } : {}),
        // Manual UI results never imply consent to a future automatic dispatch.
        persistDelay: options.manual ? false : (options.persistDelay ?? true),
        beforeGrab: current,
        ...(options.signal ? { signal: options.signal } : {}),
      })
    );
  }
  captureBookIntent(
    resourceRef: string,
    format: string,
    targetId?: string | null,
    manual = true
  ): Promise<BookIsbnIntentWitness | null> {
    return captureBookIsbnIntent(this.deps.db, resourceRef, format, targetId, manual);
  }
  async acquireBook(
    resourceRef: string,
    format: string,
    targetId: string | null,
    manual: boolean,
    options: {
      trigger?: "interactive" | "campaign" | "rss" | "auto";
      correlationId?: string;
      signal?: AbortSignal;
      beforeGrab?: () => Promise<boolean>;
    } = {}
  ): Promise<AcquireResult> {
    const monitoring = new BookMonitoringService(this.deps.db);
    const witness = await this.captureBookIntent(resourceRef, format, targetId, manual);
    if (!witness || !this.deps.loadCurrentBookPolicy) return this.bookDenied();
    const initial = witness.intent;
    const policy = await this.deps.loadCurrentBookPolicy(initial.qualityProfileId);
    if (initial.qualityProfileId !== null && policy.profileId !== initial.qualityProfileId)
      return this.bookDenied();
    const current = async () => {
      const intent = await monitoring.acquisitionIntent(resourceRef, format, targetId, manual);
      if (!intent || intent.snapshot !== initial.snapshot) return false;
      const latest = await this.deps.loadCurrentBookPolicy!(intent.qualityProfileId);
      return JSON.stringify(latest) === JSON.stringify(policy);
    };
    return this.#bookIntent.run(witness, () =>
      this.acquire(resourceRef, policy, {
        ...options,
        bookTargetId: targetId,
        representationTag: format,
        representationSlotKey: format,
        beforeGrab: async () => await current() && (!options.beforeGrab || await options.beforeGrab()),
      })
    );
  }

  async admitAcquire(
    ref: string,
    policy: DecisionPolicy,
    options: AcquireOptions,
    correlationId: string
  ): Promise<AcquireAdmission> {
    const registration = this.#registry.forResource(ref);
    if (!registration)
      return {
        options,
        denied: { ...this.bookDenied(), reason: "unknown resource" },
        audioIntent: undefined,
        bookIntent: undefined,
      };
    return this.#registry.requirePort(registration, "acquire")(ref, policy, options, correlationId);
  }
  admitGrab(ref: string, tag: string | null | undefined, slot: DurableSlot): GrabAdmission {
    const registration = this.#registry.forResource(ref);
    if (!registration) return { denied: true, audioIntent: undefined, bookIntent: undefined };
    return this.#registry.requirePort(registration, "grab")(ref, tag, slot);
  }
  async grabResourceStillWanted(ref: string) {
    const registration = this.#registry.forResource(ref);
    return registration ? this.#registry.requirePort(registration, "checkGrab")(ref) : false;
  }
  category(ref: string) {
    return this.#registry.requirePort(this.#registry.forResource(ref), "category")(ref);
  }
  private async audioAcquireAdmission(
    resourceRef: string,
    policy: DecisionPolicy,
    options: AcquireOptions
  ): Promise<AcquireAdmission> {
    const audioIntent = this.currentAudio();
    try {
      assertAudiobookIntentScope(this.deps.db, audioIntent, resourceRef);
      if (
        options.representationTag != null ||
        options.representationSlotId != null ||
        options.representationSlotKey != null ||
        createHash("sha256").update(JSON.stringify(policy)).digest("hex") !==
          audioIntent.payload.policySha256
      )
        return {
          options,
          denied: this.audioDenied(),
          audioIntent: undefined,
          bookIntent: undefined,
        };
    } catch (error) {
      if (error instanceof AudiobookIntentAdmissionError)
        return {
          options,
          denied: this.audioDenied(),
          audioIntent: undefined,
          bookIntent: undefined,
        };
      throw error;
    }
    return { options, denied: null, audioIntent, bookIntent: undefined };
  }
  private async bookAcquireAdmission(
    resourceRef: string,
    options: AcquireOptions
  ): Promise<AcquireAdmission> {
    const format = normalizeBookFormat(options.representationTag);
    if (!format)
      return {
        options,
        denied: { ...this.bookDenied(), reason: "unknown resource" },
        audioIntent: undefined,
        bookIntent: undefined,
      };
    const bookIntent =
      this.currentBook() ??
      (await this.captureBookIntent(resourceRef, format, options.bookTargetId)) ??
      undefined;
    try {
      assertBookIsbnIntentScope(this.deps.db, bookIntent, resourceRef, format);
      if (options.representationSlotKey != null && options.representationSlotKey !== format)
        return {
          options,
          denied: this.bookDenied(),
          audioIntent: undefined,
          bookIntent: undefined,
        };
    } catch (error) {
      if (!(error instanceof BookIsbnIntentAdmissionError)) throw error;
      return { options, denied: this.bookDenied(), audioIntent: undefined, bookIntent: undefined };
    }
    options = { ...options, bookTargetId: bookIntent.intent.targetId };
    return { options, denied: null, audioIntent: undefined, bookIntent };
  }
  private audioGrabAdmission(
    resourceRef: string,
    representationTag: string | null | undefined,
    durableSlot: DurableSlot
  ): GrabAdmission {
    const audioIntent = durableSlot.audiobookIntent ?? this.currentAudio();
    try {
      assertAudiobookIntentScope(this.deps.db, audioIntent, resourceRef);
      if (
        representationTag != null ||
        durableSlot.representationSlotId != null ||
        durableSlot.representationSlotKey != null
      )
        return { denied: true, audioIntent: undefined, bookIntent: undefined };
    } catch (error) {
      if (error instanceof AudiobookIntentAdmissionError)
        return { denied: true, audioIntent: undefined, bookIntent: undefined };
      throw error;
    }
    return { denied: false, audioIntent, bookIntent: undefined };
  }
  private bookGrabAdmission(
    resourceRef: string,
    representationTag: string | null | undefined,
    durableSlot: DurableSlot
  ): GrabAdmission {
    const bookIntent = durableSlot.bookIntent ?? this.currentBook();
    try {
      assertBookIsbnIntentScope(this.deps.db, bookIntent, resourceRef, representationTag);
      if (
        durableSlot.representationSlotKey != null &&
        durableSlot.representationSlotKey !== bookIntent.format
      )
        return { denied: true, audioIntent: undefined, bookIntent: undefined };
    } catch (error) {
      if (!(error instanceof BookIsbnIntentAdmissionError)) throw error;
      return { denied: true, audioIntent: undefined, bookIntent: undefined };
    }
    return { denied: false, audioIntent: undefined, bookIntent };
  }
  private async albumStillWanted(resourceRef: string) {
    const albumId = albumIdOf(resourceRef);
    if (!albumId || !this.deps.musicAlbum) return false;
    return (await this.deps.musicAlbum.wanted(albumId))?.status === "missing";
  }
  private async comicStillWanted(resourceRef: string) {
    if (!resourceRef.startsWith("comic-issue:")) return true;
    const issue = await new ComicRepository(this.deps.db).getIssue(
      resourceRef.slice("comic-issue:".length)
    );
    if (!issue) return false;
    if (!issue.fileAssetId) return true;
    if (!issue.wanted) return false;
    const asset = await this.deps.db
      .selectFrom("file_assets")
      .select("missing_since")
      .where("id", "=", issue.fileAssetId)
      .executeTakeFirst();
    return Boolean(asset?.missing_since);
  }
}
