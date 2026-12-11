import { z } from "zod";

/** Explicit safe action vocabulary. Credentials, raw URLs, requests and review tickets never persist. */
export const observeIntentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("movie-monitor"), id: z.uuid(), monitored: z.boolean() }).strict(),
  z.object({ kind: z.literal("series-monitor"), id: z.uuid(), monitored: z.boolean() }).strict(),
  z.object({ kind: z.literal("search-item"), resourceRef: z.string().regex(/^(movie|series|episode):[0-9a-f-]{36}$/i) }).strict(),
]);
export type ObserveIntent = z.infer<typeof observeIntentSchema>;
export function observeIntentRequest(action: ObserveIntent): { path: string; method: "PATCH" | "POST"; body: Record<string, unknown> } {
  if (action.kind === "search-item") return { path: "/search/acquire", method: "POST", body: { resourceRef: action.resourceRef } };
  return { path: `/${action.kind === "movie-monitor" ? "movies" : "series"}/${action.id}`, method: "PATCH", body: { monitored: action.monitored } };
}

export function observeIntentFromRequest(path: string, method: string, body: unknown): ObserveIntent | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  if (method === "POST" && path === "/search/acquire") {
    const parsed = z.object({ resourceRef: z.string() }).strict().safeParse(body);
    return parsed.success ? observeIntentSchema.safeParse({ kind: "search-item", resourceRef: parsed.data.resourceRef }).data ?? null : null;
  }
  const match = /^\/(movies|series)\/([0-9a-f-]{36})$/i.exec(path);
  if (!match || method !== "PATCH") return null;
  const parsed = z.object({ monitored: z.boolean() }).strict().safeParse(body);
  return parsed.success ? observeIntentSchema.safeParse({ kind: match[1] === "movies" ? "movie-monitor" : "series-monitor", id: match[2], monitored: parsed.data.monitored }).data ?? null : null;
}
