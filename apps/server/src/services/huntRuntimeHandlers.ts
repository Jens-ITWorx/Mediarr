import type { Db, CampaignsTable } from "@mediarr/database";
import { DomainBehaviorRegistry, getDomain } from "@mediarr/domain";
import type { AcquisitionOrchestrator, AcquireResult } from "@mediarr/acquisition";
import type { EffectCapability } from "@mediarr/effects";
import { assertCapability } from "@mediarr/effects";
import { requireAudiobookMetadata, type AuthorizeAudiobookMetadata } from "@mediarr/audiobooks";
import type { HuntCallbacks, HuntTargetPage } from "@mediarr/release-engine";
import { listHuntTargetPage } from "./huntTargets.js";
import { listAudiobookHuntTargets } from "./audiobookHuntTargets.js";
import {
  ensureAudiobookUpgradeWish,
  listAudiobookCutoffHuntTargets,
} from "./audiobookRepresentationWishes.js";
import { loadDefaultPolicy } from "./policy.js";

export interface RuntimeHuntDependencies {
  db: Db;
  orchestrator: AcquisitionOrchestrator;
  prepareIndexers: () => Promise<void>;
  authorizeAudiobookMetadata: AuthorizeAudiobookMetadata;
  authorizeDatabaseMutation: (db: Db, op: string) => Promise<EffectCapability | null>;
}
interface HuntDomainPorts {
  search: HuntCallbacks["searchOne"];
  list: (...args: Parameters<HuntCallbacks["listTargets"]>) => Promise<HuntTargetPage>;
  globalTypes: readonly CampaignsTable["type"][];
}
/** Adapters own domain-specific authority and intent rules; HuntEngine owns scheduling/backpressure. */
export function createRuntimeHuntCallbacks(
  deps: RuntimeHuntDependencies
): Pick<HuntCallbacks, "listTargets" | "searchOne"> {
  const {
    db,
    orchestrator,
    prepareIndexers,
    authorizeAudiobookMetadata,
    authorizeDatabaseMutation,
  } = deps;
  const searchOutcome = async (results: AcquireResult[]) => {
    const found = results.some(result => result.grabbed);
    const deferredUntil = results.map(result => result.pendingUntil).filter((value): value is string =>
      typeof value === "string" && Number.isFinite(Date.parse(value))).sort()[0];
    if (!deferredUntil) return { found };
    const ids = [...new Set(results.map(result => result.attemptId).filter((value): value is string => value !== null))];
    const attempt = ids.length ? await db.selectFrom("search_attempts").select("id").where("id", "in", ids)
      .where("dispatched_count", ">", 0).limit(1).executeTakeFirst() : undefined;
    return { found, deferredUntil, searched: found || attempt !== undefined };
  };
  const registry = new DomainBehaviorRegistry<HuntDomainPorts>();
  const listAudio: NonNullable<HuntDomainPorts["list"]> = async (campaign, after, limit) => {
    if (after !== null && !after.startsWith("a:")) throw new Error("Invalid Audio Hunt cursor");
    const cursor = after === null ? null : after.slice(2);
    if (campaign.type === "cutoff") {
      const page = await listAudiobookCutoffHuntTargets(db, cursor, Math.min(200, limit));
      return {
        targets: page.targets,
        nextCursor: page.nextCursor === null ? null : `a:${page.nextCursor}`,
        complete: page.complete,
      };
    }
    if (campaign.type !== "missing") throw new Error("Audio Hunt only supports missing targets");
    const page = await listAudiobookHuntTargets(db, cursor, Math.min(200, limit));
    return {
      targets: page.targets.map(({ resourceRef, cursorKey }) => ({ resourceRef, cursorKey })),
      nextCursor: page.nextCursor === null ? null : `a:${page.nextCursor}`,
      complete: page.complete,
    };
  };
  registry.register({
    declaration: getDomain("audiobook"),
    resourceKinds: ["audiobook-edition"],
    cursorNamespaces: ["a:"],
    ports: {
      list: listAudio,
      globalTypes: ["missing"],
      search: async (campaign, target, signal) => {
        await requireAudiobookMetadata(authorizeAudiobookMetadata);
        if (campaign.type !== "missing") {
          // only an explicit Audio cutoff campaign may record an upgrade and acquire beside a copy
          if (campaign.domain !== "audiobook" || campaign.type !== "cutoff")
            return { found: false };
          const wanted = await ensureAudiobookUpgradeWish(
            db,
            target.resourceRef.slice("audiobook-edition:".length),
            async (trx) => {
              await requireAudiobookMetadata(authorizeAudiobookMetadata, trx);
              assertCapability(
                await authorizeDatabaseMutation(trx, "audiobooks.upgrade-detection.hunt"),
                "DB_MUTATE",
                "audiobooks.upgrade-detection.hunt"
              );
            }
          );
          if (!wanted) return { found: false };
        }
        await prepareIndexers();
        const result = await orchestrator.acquireAudiobook(target.resourceRef, {
          manual: false,
          trigger: "campaign",
          authorize: async (trx) => {
            await requireAudiobookMetadata(authorizeAudiobookMetadata, trx);
          },
          ...(signal ? { signal } : {}),
        });
        return searchOutcome([result]);
      },
    },
  });
  const indexedSearch = async (
    _campaign: Parameters<HuntCallbacks["searchOne"]>[0],
    target: Parameters<HuntCallbacks["searchOne"]>[1],
    signal?: AbortSignal,
    bookTargetId?: string
  ) => {
    await prepareIndexers();
    const policy = await loadDefaultPolicy(db);
    const { perSlot } = await orchestrator.acquireItem(target.resourceRef, policy, {
      trigger: "campaign",
      representationSlot: target.representationSlot ?? null,
      ...(bookTargetId ? { bookTargetId } : {}),
      ...(signal ? { signal } : {}),
    });
    return searchOutcome(perSlot.map(slot => slot.result));
  };
  registry.register({
    declaration: getDomain("book"),
    resourceKinds: ["book-work", "book-edition"],
    ports: {
      search: (campaign, target, signal) =>
        indexedSearch(
          campaign,
          target,
          signal,
          target.cursorKey.startsWith("b:") ? target.cursorKey.slice(2) : undefined
        ),
    },
  });
  registry.register({
    declaration: getDomain("movie"),
    resourceKinds: ["movie"],
    ports: { search: indexedSearch },
  });
  registry.register({
    declaration: getDomain("series"),
    resourceKinds: ["episode", "season"],
    ports: { search: indexedSearch },
  });
  registry.register({
    declaration: getDomain("comic"),
    resourceKinds: ["comic-issue", "comic-volume"],
    ports: { search: indexedSearch },
  });
  return {
    listTargets: async (campaign, after, limit) => {
      const explicit = campaign.domain === null ? undefined : registry.get(campaign.domain);
      if (explicit?.ports.list) return explicit.ports.list(campaign, after, limit);
      let fallbackAfter = after;
      if (campaign.domain === null) {
        for (const registration of registry.list()) {
          if (!registration.ports.globalTypes?.includes(campaign.type) || !registration.ports.list)
            continue;
          const prefix = registration.cursorNamespaces?.[0];
          if (!prefix || (after !== null && !after.startsWith(prefix))) continue;
          const page = await registration.ports.list(campaign, after, limit);
          if (page.targets.length > 0 || !page.complete) return page;
          fallbackAfter = null;
        }
      }
      return listHuntTargetPage(db, campaign, fallbackAfter, limit);
    },
    searchOne: async (campaign, target, signal) => {
      const registration = registry.forResource(target.resourceRef);
      if (!registration) return { found: false };
      return registry.requirePort(registration, "search")(campaign, target, signal);
    },
  };
}
