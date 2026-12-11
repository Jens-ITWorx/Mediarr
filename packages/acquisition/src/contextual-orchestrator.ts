import { AsyncLocalStorage } from "node:async_hooks";
import type { EventLog } from "@mediarr/jobs";
import type { DecisionExplanationContext, DecisionPolicy } from "@mediarr/release-engine";
import {
  AcquisitionOrchestrator as BaseAcquisitionOrchestrator,
  type AcquireResult,
  type OrchestratorDeps,
} from "./orchestrator.js";

export interface RepresentationAwareAcquireOptions {
  trigger?: "interactive" | "campaign" | "rss" | "auto";
  correlationId?: string;
  representationTag?: string | null;
  representationSlotId?: string | null;
  representationSlotKey?: string | null;
  persistDelay?: boolean;
  bookTargetId?: string | null;
  beforeGrab?: () => Promise<boolean>;
  validateCurrentSetup?: boolean;
}

/**
 * Production-facing acquisition orchestrator decorator for explanation context. The base orchestrator
 * already owns all acquisition, ranking, routing, grab and import semantics; this narrow subclass only
 * exposes the durable representation identity it already receives to DecisionEngine and Activity.
 * AsyncLocalStorage keeps simultaneous HD/UHD acquisitions isolated on the shared runtime instance.
 */
export class ContextualAcquisitionOrchestrator extends BaseAcquisitionOrchestrator {
  readonly #representationContext: AsyncLocalStorage<DecisionExplanationContext>;

  constructor(deps: OrchestratorDeps) {
    const representationContext = new AsyncLocalStorage<DecisionExplanationContext>();
    const originalEvents = deps.events;
    const events = new Proxy(originalEvents, {
      get(target, property) {
        if (property === "append") {
          return async (type: string, options: Parameters<EventLog["append"]>[1] = {}) => {
            const context = representationContext.getStore();
            if (type !== "decision.made" || !context) return target.append(type, options);
            const payload =
              options.payload &&
              typeof options.payload === "object" &&
              !Array.isArray(options.payload)
                ? (options.payload as Record<string, unknown>)
                : {};
            return target.append(type, {
              ...options,
              payload: {
                ...payload,
                ...(context.representationId ? { representationId: context.representationId } : {}),
                ...(context.representationSlotKey
                  ? { representationSlotKey: context.representationSlotKey }
                  : {}),
              },
            });
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as EventLog;

    super({ ...deps, events });
    this.#representationContext = representationContext;
  }

  override async acquire(
    resourceRef: string,
    policy: DecisionPolicy,
    options: RepresentationAwareAcquireOptions = {}
  ): Promise<AcquireResult> {
    const representationId = options.representationSlotId ?? null;
    const representationSlotKey = options.representationSlotKey ?? null;
    if (!representationId && !representationSlotKey) {
      return super.acquire(resourceRef, policy, options);
    }
    return this.#representationContext.run({ representationId, representationSlotKey }, () =>
      super.acquire(resourceRef, policy, options)
    );
  }

  override async resolveTarget(
    resourceRef: string,
    representationTag?: string | null,
    policy?: DecisionPolicy
  ) {
    const resolved = await super.resolveTarget(resourceRef, representationTag, policy);
    const context = this.#representationContext.getStore();
    if (!resolved || !context) return resolved;
    return {
      ...resolved,
      target: {
        ...resolved.target,
        explanationContext: context,
      },
    };
  }
}
