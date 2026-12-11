import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { purgeAdultQueries } from "./auth.js";

const actor = "public-actor";
function clientForSession(session: unknown = {
  user: { id: actor, role: "admin" }, features: { adult: false },
}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  if (session !== undefined) client.setQueryData(["session"], session);
  return client;
}

const queuePublicKeys = [
  ["downloads", "active", null, actor, false],
  ["downloads", "history", "", null, actor, false],
  ["downloads", "home", actor, false],
  ["downloads", "home", "active", actor, false],
  ["download-clients", actor, false],
  ["jobs-recent", actor, false],
  ["downloads-observed", "all", "default", 0, actor, false],
  ["home", "recent-movies", actor, false],
  ["home", "recent-series", actor, false],
  ["home", "attention", actor, false],
];

const publicKeys = [
  ["ops-attention", actor, false],
  ["ops-undo", actor, false],
  ["ops-health", actor, false],
  ["operations-analytics", 30, actor, false],
  ...queuePublicKeys,
  ...["integrity-repair-classes", "integrity-repair-plans", "identity-conflicts",
    "integrity-audio-duplicates", "integrity-audio-duplicate-plans",
    "integrity-generic-duplicate-candidates", "integrity-generic-duplicate-remediations"]
    .map(prefix => [prefix, actor, false]),
  ["integrity-repair-findings", "audiobook.corruption", actor, false],
  ["integrity-report", actor, false, null],
  ["integrity-duplicate-assessments", actor, false, "candidates"],
  ["integrity-duplicate-assessments", actor, false, "list", null],
  ["music-deduplication", actor, "admin", false],
];

describe("initial non-adult query purge availability", () => {
  it("keeps the active public observer attached until its first held response resolves", async () => {
    const client = clientForSession();
    const key = ["integrity-repair-classes", actor, false];
    let release!: (data: string) => void;
    const held = new Promise<string>(resolve => { release = resolve; });
    const observer = new QueryObserver(client, { queryKey: key, queryFn: () => held });
    const unsubscribe = observer.subscribe(() => {});
    const query = client.getQueryCache().find({ queryKey: key, exact: true })!;
    const completion = query.promise!.catch(() => undefined);
    try {
      purgeAdultQueries(client);
      release("public classes");
      await completion;
      expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBe(query);
      expect(observer.getCurrentResult().data).toBe("public classes");
      expect(client.getQueryData(key)).toBe("public classes");
    } finally { unsubscribe(); client.clear(); }
  });

  it.each(queuePublicKeys.map(key => [JSON.stringify(key), key] as const))(
    "keeps the current public queue observer attached %s", async (_label, key) => {
      const client = clientForSession();
      let release!: (data: string) => void;
      const held = new Promise<string>(resolve => { release = resolve; });
      const observer = new QueryObserver(client, { queryKey: key, queryFn: () => held });
      const stop = observer.subscribe(() => {});
      const query = client.getQueryCache().find({ queryKey: key, exact: true })!;
      try {
        purgeAdultQueries(client);
        release("current public results");
        await query.promise;
        expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBe(query);
        expect(observer.getCurrentResult().data).toBe("current public results");
      } finally { stop(); client.clear(); }
    }
  );

  it("preserves only the current actor's known first-page public schemas", () => {
    const client = clientForSession();
    try {
      for (const key of publicKeys) client.setQueryData(key, "public");
      purgeAdultQueries(client);
      for (const key of publicKeys) expect(client.getQueryData(key), JSON.stringify(key)).toBe("public");
    } finally { client.clear(); }
  });

  const privateKeys = [
    ["downloads", "active", null],
    ["downloads", "history", "", null],
    ["downloads", "home", "active"],
    ["downloads", "active", null, actor, true],
    ["downloads", "active", "private-cursor", actor, false],
    ["downloads", "history", "private-title", null, actor, false],
    ["downloads", "active", null, "old-actor", false],
    ["downloads", "active", null, actor, "false"],
    ["downloads", "active", null, null, false],
    ["downloads", "unknown", null, actor, false],
    ["downloads-observed", "all", "default", 200, actor, false],
    ["downloads-observed", "all", "default", 0, actor, true],
    ["downloads-observed", "all", "default", 0],
    ["downloads-observed", "unknown-shape", "default", 0, actor, false],
    ["jobs-recent"],
    ["jobs-recent", actor, true],
    ["jobs-recent", "old-actor", false],
    ["download-clients"],
    ["download-clients", "old-actor", false],
    ["download-observation-job", "private-job", actor, false],
    ["home", "recent-movies"],
    ["home", "recent-movies", actor, true],
    ["home", "recent-series", "old-actor", false],
    ["home", "unknown", actor, false],
    ["integrity-repair-classes", actor, true],
    ["integrity-repair-classes"],
    ["integrity-repair-classes", "another-actor", false],
    ["integrity-repair-classes", null, false],
    ["integrity-repair-classes", actor, false, false],
    ["integrity-repair-classes", actor, "false"],
    ["integrity-repair-plan", "private-plan", actor, false],
    ["integrity-repair-dry-run", "corruption.recycle", { assetId: "private-asset" }, actor, false],
    ["integrity-report", actor, false, "private-cursor"],
    ["integrity-report", actor, false],
    ["integrity-duplicate-assessments", actor, false, "history", "private-assessment", null],
    ["integrity-duplicate-assessments", actor, false, "list", "private-cursor"],
    ["integrity-duplicate-assessments", actor, false, "unknown"],
    ["music-deduplication", actor, "operator", false],
    ["music-deduplication", actor, "admin", true],
    ["integrity-repair-findings", "adult-private", actor, false],
    ["adult", "items"],
    ["rename-preview", "adult-scene:private"],
    ["workbench", "unregistered-media", "private-target"],
  ];

  it("removes already cached private identifiers and malformed false scopes", () => {
    const client = clientForSession();
    try {
      for (const key of privateKeys) client.setQueryData(key, "private cache");
      purgeAdultQueries(client);
      for (const key of privateKeys) expect(client.getQueryData(key), JSON.stringify(key)).toBeUndefined();
    } finally { client.clear(); }
  });

  it("keeps the purge closed before any session has loaded", () => {
    const client = clientForSession();
    client.removeQueries({ queryKey: ["session"] });
    try {
      for (const key of publicKeys) client.setQueryData(key, "cached");
      purgeAdultQueries(client);
      for (const key of publicKeys) expect(client.getQueryData(key)).toBeUndefined();
    } finally { client.clear(); }
  });

  it.each(privateKeys.map(key => [JSON.stringify(key), key] as const))(
    "cancels private or unrecognized held query %s before its late response", async (_label, key) => {
      const client = clientForSession();
      let release!: (data: string) => void;
      const held = new Promise<string>(resolve => { release = resolve; });
      const observer = new QueryObserver(client, { queryKey: key, queryFn: () => held });
      const unsubscribe = observer.subscribe(() => {});
      const query = client.getQueryCache().find({ queryKey: key, exact: true })!;
      const completion = query.promise!.catch(() => undefined);
      try {
        purgeAdultQueries(client);
        expect(client.getQueryData(key)).toBeUndefined();
        expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBeUndefined();
        release("late private response");
        await completion;
        await held;
        expect(client.getQueryData(key)).toBeUndefined();
        expect(observer.getCurrentResult().data).not.toBe("late private response");
      } finally { unsubscribe(); client.clear(); }
    }
  );

  it("keeps public lists for a session the server names no private features to", () => {
    const client = clientForSession({ user: { id: actor, role: "admin" } });
    try {
      for (const key of publicKeys) client.setQueryData(key, "cached");
      purgeAdultQueries(client);
      for (const key of publicKeys) expect(client.getQueryData(key)).toBe("cached");
    } finally { client.clear(); }
  });

  it.each([
    null, {},
    { user: { id: actor, role: "admin" }, features: { adult: true } },
    { user: { id: actor, role: "admin" }, features: { adult: "false" } },
    { user: { id: actor, role: "admin" }, features: null },
    { user: { id: null, role: "admin" }, features: { adult: false } },
    { user: { id: "", role: "admin" }, features: { adult: false } },
  ])(
    "does not preserve false-key data without a known non-adult session: %j", session => {
      const client = clientForSession(session);
      try {
        for (const key of publicKeys) client.setQueryData(key, "cached");
        purgeAdultQueries(client);
        for (const key of publicKeys) expect(client.getQueryData(key)).toBeUndefined();
      } finally { client.clear(); }
    }
  );

  it.each([undefined, null, "unknown"])("does not preserve an unknown Music role %j", role => {
    const client = clientForSession({ user: { id: actor, role }, features: { adult: false } });
    const key = ["music-deduplication", actor, role, false];
    try {
      client.setQueryData(key, "cached");
      purgeAdultQueries(client);
      expect(client.getQueryData(key)).toBeUndefined();
    } finally { client.clear(); }
  });
});


it("keeps the current public comparison observer, drops foreign/private facts, and retains uncertain acquisition barriers", async () => {
  const client = clientForSession();
  const key = ["video-candidate-comparison", actor, false, "admin", "exact-evaluation"];
  const stale = [
    ["video-candidate-comparison", "old-actor", false, "admin", "exact-evaluation"],
    ["video-candidate-comparison", actor, true, "admin", "exact-evaluation"],
    ["video-candidate-comparison", actor, false, "operator", "exact-evaluation"],
    ["video-candidate-comparison", actor, false, "admin", {}],
    ["video-candidate-comparison", actor, false, "admin"],
    ["video-candidate-comparison", actor, false, "admin", "exact-evaluation", "legacy-extra"],
  ];
  for (const old of stale) client.setQueryData(old, "private recorded facts");
  let release!: (value: string) => void;
  const held = new Promise<string>(resolve => { release = resolve; });
  const observer = new QueryObserver(client, { queryKey: key, queryFn: () => held });
  const stop = observer.subscribe(() => {});
  const query = client.getQueryCache().find({ queryKey: key, exact: true })!;
  const barrier = client.getMutationCache().build(client, {
    mutationKey: ["manual-video-issued", actor], retry: false, gcTime: Infinity,
    mutationFn: async () => { throw new Error("Unknown issued outcome"); },
  });
  await barrier.execute(undefined).catch(() => undefined);
  try {
    purgeAdultQueries(client);
    for (const old of stale) expect(client.getQueryData(old), JSON.stringify(old)).toBeUndefined();
    expect(client.getQueryCache().find({ queryKey: key, exact: true })).toBe(query);
    expect(client.getMutationCache().findAll({ mutationKey: ["manual-video-issued", actor] })).toEqual([barrier]);
    expect(barrier.state.status).toBe("error");
    release("current public comparison");
    await query.promise;
    expect(observer.getCurrentResult().data).toBe("current public comparison");
    expect(client.getQueryData(key)).toBe("current public comparison");
  } finally { stop(); client.clear(); }
});


it("keeps the role-bound public Settings client observer while dropping private or foreign client metadata", async () => {
  const client = clientForSession();
  const current = ["download-clients", actor, false, "admin"];
  const old = [["download-clients", "old-actor", false, "admin"], ["download-clients", actor, true, "admin"], ["download-clients", actor, false, "operator"], ["download-clients", actor, false, "admin", "extra"]];
  for (const key of old) client.setQueryData(key, "old private configuration");
  const legacy = ["download-clients", actor, false];
  client.setQueryData(legacy, "existing public client view");
  let release!: (value: string) => void;
  const held = new Promise<string>(resolve => { release = resolve; });
  const observer = new QueryObserver(client, { queryKey: current, queryFn: () => held });
  const stop = observer.subscribe(() => {});
  const query = client.getQueryCache().find({ queryKey: current, exact: true })!;
  try {
    purgeAdultQueries(client);
    for (const key of old) expect(client.getQueryData(key), JSON.stringify(key)).toBeUndefined();
    expect(client.getQueryData(legacy)).toBe("existing public client view");
    expect(client.getQueryCache().find({ queryKey: current, exact: true })).toBe(query);
    release("current authorized admin configuration");
    await query.promise;
    expect(observer.getCurrentResult().data).toBe("current authorized admin configuration");
  } finally { stop(); client.clear(); }
});
