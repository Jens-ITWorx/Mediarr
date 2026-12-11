import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { purgeAdultQueries } from "./auth.js";
import { isCanonicalPublicVideoListParams } from "./lib/library-list-search.js";

const actor = "library-actor";
const params = "q=Alien&genre=Drama&decade=1990&rootFolderId=old-root&representationProfileId=profile&publicOnly=1&includeFacets=1";
const client = () => { const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } }); qc.setQueryData(["session"], { user: { id: actor, role: "admin" }, features: { adult: false } }); return qc; };
describe("public filtered video-library observer lifetime", () => {
  for (const kind of ["movies", "series"]) it(`${kind}: retains the held current public filtered observer, not foreign or legacy metadata`, async () => {
    const qc = client(), key = [kind, "list", actor, false, "admin", params];
    let release!: (value: string) => void;
    const held = new Promise<string>(resolve => { release = resolve; });
    const observer = new QueryObserver(qc, { queryKey: key, queryFn: () => held });
    const unsubscribe = observer.subscribe(() => {}), query = qc.getQueryCache().find({ queryKey: key, exact: true })!;
    const completion = query.promise!;
    const denied = [[kind, "list", "other", false, "admin", params], [kind, "list", actor, true, "admin", params], [kind, "list", actor, false, "user", params], [kind, "list", params], [kind, "list", actor, false, "admin", "includeFacets=1"], [kind, "list", actor, false, "admin", params + "&cursor=private"]];
    for (const stale of denied) qc.setQueryData(stale, "old metadata");
    try {
      purgeAdultQueries(qc);
      expect(qc.getQueryCache().find({ queryKey: key, exact: true })).toBe(query);
      expect(query.getObserversCount()).toBe(1);
      for (const stale of denied) expect(qc.getQueryData(stale)).toBeUndefined();
      release("fresh public selection"); await completion;
      expect(observer.getCurrentResult().data).toBe("fresh public selection");
    } finally { release("cleanup"); unsubscribe(); qc.clear(); }
  });
  it("keeps an open Series detail read attached: it is not a library list", async () => {
    const qc = client(), key = ["series", "10000000-0000-4000-8000-000000000102"];
    let release!: (value: string) => void;
    const held = new Promise<string>(resolve => { release = resolve; });
    const observer = new QueryObserver(qc, { queryKey: key, queryFn: () => held });
    const unsubscribe = observer.subscribe(() => {}), query = qc.getQueryCache().find({ queryKey: key, exact: true })!;
    const completion = query.promise!;
    try {
      purgeAdultQueries(qc);
      expect(qc.getQueryCache().find({ queryKey: key, exact: true })).toBe(query);
      release("series detail"); await completion;
      expect(observer.getCurrentResult().data).toBe("series detail");
    } finally { release("cleanup"); unsubscribe(); qc.clear(); }
  });
  it("retains only the current role after a role change", () => {
    const qc = client();
    const old = ["movies", "list", actor, false, "admin", params], current = ["movies", "list", actor, false, "user", params];
    qc.setQueryData(old, "old admin metadata"); qc.setQueryData(current, "current public metadata");
    qc.setQueryData(["session"], { user: { id: actor, role: "user" }, features: { adult: false } });
    purgeAdultQueries(qc); expect(qc.getQueryData(old)).toBeUndefined(); expect(qc.getQueryData(current)).toBe("current public metadata"); qc.clear();
  });
  it.each(["publicOnly=0", "publicOnly=true", "publicOnly=1&publicOnly=1", "q=%20Alien&publicOnly=1", "genre=Drama&publicOnly=1&unknown=private", "decade=1991&publicOnly=1", "filter=bogus&publicOnly=1", "includeFacets=1&publicOnly=1"])("rejects noncanonical cache schema %s", value => {
    expect(isCanonicalPublicVideoListParams(value)).toBe(false);
  });
});
