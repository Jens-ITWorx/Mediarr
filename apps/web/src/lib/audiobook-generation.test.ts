import { afterEach, expect, it, vi } from "vitest";
import {
  audiobookGenerationActor,
  reviewAudiobookGeneration,
  queueAudiobookGeneration,
} from "./audiobook-generation.js";

const editionId = "00000000-0000-4000-8000-000000000001";
const representationId = "00000000-0000-4000-8000-000000000002";
const session = {
  user: { id: "fixture-admin", username: "fixture", role: "admin" },
  expiresAt: "2099-01-01T00:00:00.000Z",
  mfaRequired: true,
  mfaVerifiedAt: "2026-10-18T18:00:00.000Z",
  stepUpExpiresAt: null,
  mfaEnrollmentRequired: false,
  mfaPolicy: "optional",
};
const review = () => ({
  version: 1,
  mode: "desired",
  editionId,
  representationId,
  bitrate: "128k",
  desiredRevision: "a".repeat(64),
  sourceRevision: "b".repeat(64),
  generationRevision: "c".repeat(64),
  policyRevision: "d".repeat(64),
  readinessRevision: "e".repeat(64),
  reviewRevision: "f".repeat(64),
  reviewToken: "1".repeat(64),
  expiresAt: new Date(Date.now() + 120_000).toISOString(),
  libraryRoot: "/library/Desired",
  audioPolicy: { version: 1, target: { version: 1, tier: "lossy", codec: "aac" } },
  canGenerate: true,
  reason: null,
});
const ack = {
  version: 1,
  editionId,
  representationId,
  jobId: "00000000-0000-4000-8000-000000000003",
  desiredRevision: "a".repeat(64),
  reviewRevision: "f".repeat(64),
  disposition: "queued",
};
const response = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
function fixture(
  options: {
    current?: unknown;
    actor?: unknown;
    observe?: unknown;
    acknowledgement?: unknown;
    status?: number;
    reviewStatus?: number;
  } = {}
) {
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/auth/session")) return response(options.actor ?? session);
    if (url.endsWith("/operations/observe")) return response(options.observe ?? { observe: false });
    if (init?.method === "POST")
      return response(options.acknowledgement ?? ack, options.status ?? 202);
    return response(options.current ?? review(), options.reviewStatus ?? 200);
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}
afterEach(() => vi.unstubAllGlobals());
it("reviews uncached desired generation under an enrolled administrator without writes", async () => {
  const fetcher = fixture();
  const value = await reviewAudiobookGeneration(
    editionId,
    representationId,
    "128k",
    audiobookGenerationActor(session),
    () => {}
  );
  expect(value).toMatchObject({ mode: "desired", libraryRoot: "/library/Desired" });
  expect(fetcher.mock.calls.every(([, init]) => init?.cache === "no-store" && !init.method)).toBe(
    true
  );
});
it("sends one exact desired confirmation and accepts only the matching queued job", async () => {
  const fetcher = fixture();
  const current = await reviewAudiobookGeneration(
    editionId,
    representationId,
    "128k",
    audiobookGenerationActor(session),
    () => {}
  );
  const result = await queueAudiobookGeneration(
    current,
    "128k",
    audiobookGenerationActor(session),
    () => {},
    () => {}
  );
  expect(result).toEqual({ jobId: ack.jobId });
  const writes = fetcher.mock.calls.filter(([, init]) => init?.method === "POST");
  expect(writes).toHaveLength(1);
  expect(writes[0]![0]).toMatch(/\/desired-m4b$/);
  expect(JSON.parse(writes[0]![1]!.body as string)).toEqual({
    bitrate: "128k",
    expectedReviewRevision: "f".repeat(64),
    reviewToken: "1".repeat(64),
    expiresAt: current.mode === "desired" ? current.expiresAt : null,
  });
});
it.each(["source", "actor", "observe", "expiry", "unavailable"])(
  "refuses %s drift without a request",
  async (kind) => {
    const before = review();
    if (kind === "expiry") before.expiresAt = "2000-01-01T00:00:00.000Z";
    const fetcher = fixture({
      ...(kind === "source" ? { current: { ...review(), reviewRevision: "2".repeat(64) } } : {}),
      ...(kind === "actor" ? { actor: { ...session, expiresAt: "2098-01-01T00:00:00.000Z" } } : {}),
      ...(kind === "observe" ? { observe: { observe: true } } : {}),
      ...(kind === "unavailable" ? { reviewStatus: 503 } : {}),
    });
    await expect(
      queueAudiobookGeneration(
        before,
        "128k",
        audiobookGenerationActor(session),
        () => {},
        () => {}
      )
    ).rejects.toThrow();
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
  }
);
it.each([200, 204, 500])(
  "does not treat HTTP %i as a queued acknowledgement or retry",
  async (status) => {
    const fetcher = fixture({ status });
    await expect(
      queueAudiobookGeneration(
        review(),
        "128k",
        audiobookGenerationActor(session),
        () => {},
        () => {}
      )
    ).rejects.toThrow();
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  }
);
it("never falls back to legacy after a failed desired review", async () => {
  const fetcher = fixture({ reviewStatus: 404 });
  await expect(
    reviewAudiobookGeneration(
      editionId,
      representationId,
      "128k",
      audiobookGenerationActor(session),
      () => {}
    )
  ).rejects.toThrow();
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
});
