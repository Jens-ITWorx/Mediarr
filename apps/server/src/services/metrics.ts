import { Counter, Histogram, Registry, collectDefaultMetrics } from "prom-client";
import type { FastifyInstance } from "fastify";
import type { Runtime } from "./runtime.js";
import type { JobChange } from "@mediarr/jobs";
import { isAdultJobType } from "./adultScope.js";

/** Single label every adult-private job type, event type and route collapses into (D5). */
export const PRIVATE_METRIC_LABEL = "private";

/** Fold `adult.*` job/event types so the exposition never names a private workflow. */
export function metricTypeLabel(type: string): string {
  return isAdultJobType(type.toLowerCase()) ? PRIVATE_METRIC_LABEL : type;
}

/** Fold every `/api/v1/adult` route (and any route under an `/adult` segment) into one label. */
export function metricRouteLabel(route: string): string {
  return /(?:^|\/)adult(?:\/|$)/i.test(route) ? PRIVATE_METRIC_LABEL : route;
}

/**
 * Prometheus-compatible metrics baseline. One registry per app instance (tests build many apps
 * in one process, so the default global registry would collide).
 */
export function createMetrics(app: FastifyInstance, runtime: Runtime): Registry {
  const register = new Registry();
  collectDefaultMetrics({ register });

  const httpDuration = new Histogram({
    name: "mediarr_http_request_duration_seconds",
    help: "API request duration",
    labelNames: ["method", "route", "status"],
    buckets: [0.005, 0.025, 0.1, 0.25, 1, 2.5, 10],
    registers: [register],
  });

  const jobTransitions = new Counter({
    name: "mediarr_job_transitions_total",
    help: "Job status transitions",
    labelNames: ["type", "status"],
    registers: [register],
  });

  const eventsTotal = new Counter({
    name: "mediarr_events_total",
    help: "Domain events appended",
    labelNames: ["type"],
    registers: [register],
  });

  app.addHook("onResponse", (req, reply, done) => {
    const route = metricRouteLabel(req.routeOptions?.url ?? "unmatched");
    httpDuration.observe(
      { method: req.method, route, status: String(reply.statusCode) },
      reply.elapsedTime / 1000
    );
    done();
  });

  runtime.engine.changes.on("change", (change: JobChange) => {
    jobTransitions.inc({ type: metricTypeLabel(change.type), status: change.status });
  });
  runtime.events.live.on("event", (event: { type: string }) => {
    eventsTotal.inc({ type: metricTypeLabel(event.type) });
  });

  return register;
}
