import { readFileSync } from "node:fs";
import { runInNewContext } from "../i18n/test-context.js";
import ts from "typescript";
import { expect, it } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";

const source = ts.createSourceFile(
  "MusicOrganize.tsx",
  readFileSync(new URL("./MusicOrganize.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
const callbacks = new Map<string, ts.ArrowFunction>();
let authorityChange: ts.IfStatement | undefined, queryKey: ts.Expression | undefined;
function visit(node: ts.Node) {
  if (
    ts.isIfStatement(node) &&
    node.expression.getText(source) === "authority.current.scope !== actorScope"
  )
    authorityChange = node;
  if (ts.isPropertyAssignment(node) && node.name.getText(source) === "queryKey")
    queryKey = node.initializer;
  if (ts.isVariableDeclaration(node) && node.initializer) {
    const callback = ts.isArrowFunction(node.initializer)
      ? node.initializer
      : ts.isCallExpression(node.initializer)
        ? node.initializer.arguments[0]
        : null;
    if (callback && ts.isArrowFunction(callback))
      callbacks.set(node.name.getText(source), callback);
  }
  ts.forEachChild(node, visit);
}
visit(source);
function fixture() {
  const states: unknown[] = [],
    busy: boolean[] = [];
  const context = {
    fresh: true,
    actorScope: "album:actor",
    data: { page: { revision: "a".repeat(64), nextCursor: "next-file" } },
    nav: {
      cursors: [null] as Array<string | null>,
      position: 0,
      revision: null as string | null,
      epoch: 0,
    },
    generation: 0,
    live: { current: { scope: "album:actor", epoch: 0, generation: 0 } },
    pending: { current: 0 },
    onlineManager: { isOnline: () => true },
    props: { onBusy: (value: boolean) => busy.push(value) },
    setBusy: (_value: boolean) => {},
    setNavigation: (value: unknown) => states.push(value),
  };
  const run = (name: string, argument?: boolean) =>
    runInNewContext(
      ts.transpileModule(`(${callbacks.get(name)!.getText(source)})`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText,
      context
    )(argument);
  return { context, states, busy, run };
}
it("a next page binds membership and synchronously revokes the previous navigation scope", () => {
  const f = fixture();
  f.run("goPage", true);
  f.run("goPage", true);
  expect(f.states).toEqual([
    {
      scope: "album:actor",
      cursors: [null, "next-file"],
      position: 1,
      revision: "a".repeat(64),
      epoch: 1,
    },
  ]);
});
it.each(["pending", "offline", "actor", "actor-ABA", "epoch", "unknown"])(
  "does not navigate or reload after %s",
  (kind) => {
    const f = fixture();
    if (kind === "pending") f.context.pending.current = 1;
    if (kind === "offline") f.context.onlineManager.isOnline = () => false;
    if (kind === "actor") f.context.live.current.scope = "other";
    if (kind === "actor-ABA") f.context.live.current.generation += 2;
    if (kind === "epoch") f.context.live.current.epoch++;
    if (kind === "unknown") f.context.fresh = false;
    f.run("goPage", true);
    expect(f.states).toEqual([]);
    if (kind !== "unknown") {
      f.run("reload");
      expect(f.states).toEqual([]);
    }
  }
);
it("reload requires a new first-page query rather than reusing its cached review", () => {
  const f = fixture();
  f.context.nav.position = 1;
  f.context.nav.cursors.push("next-file");
  f.run("reload");
  expect(f.states).toEqual([
    { scope: "album:actor", cursors: [null], position: 0, revision: null, epoch: 1 },
  ]);
});
it("an older batch release cannot free the current page's parent barrier", () => {
  const f = fixture();
  f.run("reportBusy", true);
  f.run("reportBusy", true);
  f.run("reportBusy", false);
  expect(f.context.pending.current).toBe(1);
  expect(f.busy).toEqual([true, true, true]);
  f.run("goPage", true);
  expect(f.states).toEqual([]);
  f.run("reportBusy", false);
  expect(f.context.pending.current).toBe(0);
  expect(f.busy.at(-1)).toBe(false);
});
it("real Query cannot revive an actor A review after A-B-A with equal cached timestamps", () => {
  expect(authorityChange).toBeDefined();
  expect(queryKey).toBeDefined();
  const context = {
    actorScope: "album:A",
    authority: { current: { scope: "album:A", generation: 0 } },
    generation: 0,
    props: { resourceRef: "album", actorId: "A" },
    after: null,
    nav: { revision: null, epoch: 0 },
  };
  const evaluate = (code: string) =>
    runInNewContext(
      ts.transpileModule(code, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText,
      context
    );
  const render = (actor: string) => {
    context.actorScope = `album:${actor}`;
    context.props.actorId = actor;
    evaluate(authorityChange!.getText(source));
    context.generation = context.authority.current.generation;
    return evaluate(`(${queryKey!.getText(source)})`) as unknown[];
  };
  const client = new QueryClient();
  try {
    const a = render("A");
    client.setQueryData(a, { actor: "A" }, { updatedAt: 42 });
    const observer = new QueryObserver(client, { queryKey: a, enabled: false });
    expect(observer.getCurrentResult().data).toEqual({ actor: "A" });
    const b = render("B");
    client.setQueryData(b, { actor: "B" }, { updatedAt: 42 });
    observer.setOptions({ queryKey: b, enabled: false });
    expect(observer.getCurrentResult().dataUpdatedAt).toBe(42);
    const restored = render("A");
    observer.setOptions({ queryKey: restored, enabled: false });
    expect(context.generation).toBe(2);
    expect(restored).not.toEqual(a);
    expect(observer.getCurrentResult().data).toBeUndefined();
  } finally {
    client.clear();
  }
});
