import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import ts from "typescript";
import {
  requireRepresentation,
  makeMediaTarget,
  withRepresentation,
  RepresentationRequiredError,
  DomainBehaviorRegistry,
  getDomain,
} from "@mediarr/domain";
import { randomUUID } from "node:crypto";

/**
 * V3-C3 — the representation architecture gate. Locks the "no implicit-slot fallback" contract so a
 * future refactor that lets a representation-scoped operation omit its slot (reintroducing the identity
 * loss C3 fixed) fails the build:
 *  (1) the typed guard `requireRepresentation` refuses a multi-representation op without an explicit slot;
 *  (2) the CommandService representation-delete methods take a REQUIRED (non-optional, non-nullable)
 *      slotKey — a representation delete cannot be invoked without a concrete slot (compile-time);
 *  (3) the compat DELETE routes thread the persona's own slot (variant.slotKey → representationSlot) for
 *      a multi-representation entity, so the deletion is scoped by durable identity, not guessed.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const commandsSrc = readFileSync(path.join(here, "services", "commands.ts"), "utf8");
const compatSrc = readFileSync(path.join(here, "routes", "compat.ts"), "utf8");
const runtimeSrc = readFileSync(path.join(here, "services", "runtime.ts"), "utf8");
const huntTargetsSrc = readFileSync(path.join(here, "services", "huntTargets.ts"), "utf8");
const huntRuntimeSrc = readFileSync(path.join(here, "services", "huntRuntimeHandlers.ts"), "utf8");
const huntScannersSrc = readFileSync(path.join(here, "services", "huntDomainScanners.ts"), "utf8");
const orchestratorSrc = readFileSync(
  path.resolve(here, "..", "..", "..", "packages", "acquisition", "src", "orchestrator.ts"),
  "utf8"
);
const itemHandlersSrc = readFileSync(
  path.resolve(here, "..", "..", "..", "packages", "acquisition", "src", "domain-item-handlers.ts"),
  "utf8"
);

describe("representation architecture gate", () => {
  it("(1) requireRepresentation forbids an implicit-slot fallback in a multi-representation context", () => {
    const t = makeMediaTarget({ domain: "movie", identityId: randomUUID() });
    expect(() => requireRepresentation(t, true, "delete")).toThrow(RepresentationRequiredError);
    expect(requireRepresentation(withRepresentation(t, "2160p"), true, "delete")).toBe("2160p");
    expect(requireRepresentation(t, false, "delete")).toBeUndefined(); // single-rep → no slot needed
  });

  it("(2) the representation-delete methods require a concrete slotKey (compile-time, non-optional)", () => {
    // a required `slotKey: string` — NOT `slotKey?:` and NOT `slotKey: string | null`
    expect(commandsSrc).toMatch(/#deleteMovieRepresentation\([^)]*\bslotKey:\s*string\b/);
    expect(commandsSrc).toMatch(/#deleteSeriesRepresentation\([^)]*\bslotKey:\s*string\b/);
    expect(commandsSrc).not.toMatch(/#deleteMovieRepresentation\([^)]*slotKey\?:/);
    expect(commandsSrc).not.toMatch(/#deleteSeriesRepresentation\([^)]*slotKey\?:/);
    // and the representation delete selects files by the stored slot_key (durable identity), not by name
    expect(commandsSrc).toMatch(/movie_representations\.slot_key/);
    expect(commandsSrc).toMatch(/where\("movie_representations\.slot_key", "=", slotKey\)/);
  });

  it("(3) the compat DELETE routes scope a multi-representation delete to the persona's own slot", () => {
    // movie + series delete both pass representationSlot: variant.slotKey when the entity is multi-rep
    const passesSlot = /representationSlot: variant\.slotKey/g;
    const matches = compatSrc.match(passesSlot) ?? [];
    expect(matches.length).toBeGreaterThanOrEqual(2); // movie delete AND series delete
    // the personas carry an explicit slot key (never null) so the scope is always defined
    expect(compatSrc).toMatch(/slotKey: "1080p"/);
    expect(compatSrc).toMatch(/slotKey: "2160p"/);
  });

  it("(4) the compat SEARCH is representation-scoped: the persona's slot flows into the acquire.search payload", () => {
    // every compat enqueueSearch CALL passes the persona's own slot (the definition line is excluded)
    const calls = [...compatSrc.matchAll(/await enqueueSearch\([^;]*?\)/g)];
    expect(calls.length).toBeGreaterThanOrEqual(3);
    for (const m of calls)
      expect(m[0], `enqueueSearch call must pass variant.slotKey: ${m[0]}`).toMatch(
        /variant\.slotKey/
      );
    // requestAcquisitionSearch takes a typed MediaTarget and puts the slot durably in the job payload
    expect(commandsSrc).toMatch(/requestAcquisitionSearch\s*\(\s*target:\s*MediaTarget/);
    expect(commandsSrc).toMatch(/representationSlot: target\.representationSlot/);
    // acquireItem honours the scope (skips non-matching slots) — the durable identity, not re-derivation
    expect(orchestratorSrc).toMatch(/this\.#itemHandlers\.forResource\(resourceRef\)/);
    expect(orchestratorSrc).toMatch(/this\.#itemHandlers\.requirePort\(/);
    expect(
      itemHandlersSrc.match(
        /options\.representationSlot && slot\.key !== options\.representationSlot/g
      )
    ).toHaveLength(2);
  });

  it("(5) HUNT target discovery is REPRESENTATION-AWARE (no legacy any-file masking a missing rep)", async () => {
    // A4: the runtime consumes the page contract (nextCursor/complete), not the legacy array.
    expect(huntRuntimeSrc).toMatch(
      /import\s*\{\s*listHuntTargetPage\s*\}\s*from "\.\/huntTargets\.js"/
    );
    const source = ts.createSourceFile("runtime.ts", runtimeSrc, ts.ScriptTarget.Latest, true);
    const callbacks: ts.CallExpression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node) && node.expression.getText(source) === "HuntEngine") {
        const options = node.arguments?.[1];
        if (options && ts.isObjectLiteralExpression(options)) {
          for (const property of options.properties)
            if (
              ts.isSpreadAssignment(property) &&
              ts.isCallExpression(property.expression) &&
              property.expression.expression.getText(source) === "createRuntimeHuntCallbacks"
            )
              callbacks.push(property.expression);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(callbacks).toHaveLength(1);
    const adapterSource = ts.createSourceFile(
      "huntRuntimeHandlers.ts",
      huntRuntimeSrc,
      ts.ScriptTarget.Latest,
      true
    );
    const factory = adapterSource.statements.find(
      (node): node is ts.FunctionDeclaration =>
        ts.isFunctionDeclaration(node) && node.name?.text === "createRuntimeHuntCallbacks"
    );
    expect(factory).toBeDefined();
    const callback = factory!.getText(adapterSource).replace(/^export\s+/, "");
    const emitted = ts.transpileModule(`return (${callback});`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText;
    const db = { fixture: "hunt-db" };
    const legacyResult = {
      targets: [{ representationSlot: "2160p" }],
      nextCursor: null,
      complete: true,
    };
    const legacy = vi.fn(async () => legacyResult);
    const audio = vi.fn(async () => ({
      targets: [] as { resourceRef: string; cursorKey: string }[],
      nextCursor: "next" as string | null,
      complete: false,
    }));
    // Execute only the actual wired callback with inert readers, not the side-effectful runtime.
    const audioCutoff = vi.fn(async () => ({
      targets: [] as { resourceRef: string; cursorKey: string }[],
      nextCursor: "c1" as string | null,
      complete: false,
    }));
    const createCallbacks = new Function(
      "DomainBehaviorRegistry",
      "getDomain",
      "listHuntTargetPage",
      "listAudiobookHuntTargets",
      "listAudiobookCutoffHuntTargets",
      emitted
    )(DomainBehaviorRegistry, getDomain, legacy, audio, audioCutoff);
    const discover = createCallbacks({ db }).listTargets as (
      campaign: { domain: string | null; type: string },
      after: string | null,
      limit: number
    ) => Promise<unknown>;
    for (const domain of ["movie", null]) {
      const campaign = { domain, type: "missing" };
      expect(await discover(campaign, "m:cursor", 11)).toEqual(legacyResult);
      expect(legacy).toHaveBeenLastCalledWith(db, campaign, "m:cursor", 11);
    }
    expect(audio).not.toHaveBeenCalled();
    legacy.mockClear();
    const global = { domain: null, type: "missing" };
    expect(await discover(global, null, 250)).toEqual({
      targets: [],
      nextCursor: "a:next",
      complete: false,
    });
    expect(audio).toHaveBeenLastCalledWith(db, null, 200);
    expect(legacy).not.toHaveBeenCalled();
    audio.mockResolvedValueOnce({
      targets: [{ resourceRef: "audiobook:fixture", cursorKey: "fixture" }],
      nextCursor: null,
      complete: true,
    });
    expect(await discover(global, "a:prior", 11)).toEqual({
      targets: [{ resourceRef: "audiobook:fixture", cursorKey: "fixture" }],
      nextCursor: null,
      complete: true,
    });
    expect(audio).toHaveBeenLastCalledWith(db, "prior", 11);
    expect(legacy).not.toHaveBeenCalled();
    audio.mockResolvedValueOnce({ targets: [], nextCursor: null, complete: true });
    expect(await discover(global, "a:prior", 11)).toEqual(legacyResult);
    expect(legacy).toHaveBeenLastCalledWith(db, global, null, 11);
    const calls = audio.mock.calls.length;
    await expect(
      discover({ domain: "audiobook", type: "missing" }, "m:cursor", 11)
    ).rejects.toThrow(/cursor/);
    await expect(discover({ domain: "audiobook", type: "upgrade" }, null, 11)).rejects.toThrow(
      /missing/
    );
    expect(audio.mock.calls).toHaveLength(calls);
    // Ledger #286: only an explicit Audio cutoff campaign reads the cutoff wishes, with its own cursor.
    expect(audioCutoff).not.toHaveBeenCalled();
    expect(await discover({ domain: "audiobook", type: "cutoff" }, null, 250)).toEqual({
      targets: [],
      nextCursor: "a:c1",
      complete: false,
    });
    expect(audioCutoff).toHaveBeenLastCalledWith(db, null, 200);
    await expect(discover({ domain: "audiobook", type: "cutoff" }, "m:cursor", 11)).rejects.toThrow(
      /cursor/
    );
    expect(audio.mock.calls).toHaveLength(calls);
    // The wired helper reads slot-level presence; behavior tests cover sibling masking.
    expect(huntTargetsSrc).toMatch(/collectHuntTargets/);
    expect(huntScannersSrc).toMatch(/episode_representation_files/);
    expect(huntScannersSrc).toMatch(/movie_representation_files/);
    // Legacy presence is usable only without representations and for the default slot.
    expect(huntScannersSrc).toMatch(/else if \(reps\.length === 0 && slot\.key === "default"\)/);
    // A multi-representation target carries its canonical slot into runtime acquisition and cooldown scope.
    expect(huntScannersSrc).toMatch(/representationSlot:\s*slot\.key/);
    expect(huntRuntimeSrc).toMatch(/representationSlot:\s*target\.representationSlot/);
  });

  it("(6) RSS routes by DESIRED representation (quality-eligibility, not release key) and FAILS CLOSED for multi-rep (V4-C3 Phase P)", () => {
    expect(orchestratorSrc).toMatch(/#rssRepresentationSlot/);
    expect(orchestratorSrc).toMatch(/const repSlot = await this\.#rssRepresentationSlot\(/);
    // eligibility is quality-driven, not derived from the release resolution key name
    expect(orchestratorSrc).toMatch(/#slotAcceptsResolution/);
    // a multi-representation item that cannot be routed to exactly one monitored slot FAILS CLOSED
    // (skips) — it must never fall through to a non-slotted grab that edition-recycles the sibling
    expect(orchestratorSrc).toMatch(/unresolved_multirep/);
    expect(orchestratorSrc).toMatch(/repSlot\.status === "unresolved_multirep"[\s\S]*continue/);
  });

  it("(7) V4-C3 — import resolves the grab's DURABLE slot identity, never re-matching the current profile's clientTag, and fails closed", () => {
    // the durable columns are what import resolves against
    expect(orchestratorSrc).toMatch(/representation_slot_id/);
    expect(orchestratorSrc).toMatch(/representation_slot_key/);
    // fail-closed: a representation-scoped grab whose slot is unresolvable throws, never edition fallback
    expect(orchestratorSrc).toMatch(/RepresentationSlotUnresolvedError/);
    // the resolver no longer matches grabs by the profile's (clientTag ?? key) as the PRIMARY path:
    // the durable resolvers take a grab object, not a bare tag string
    expect(orchestratorSrc).toMatch(/#resolveMovieSlot\(\s*[^)]*grab:/s);
  });
});
