import { spawn, type ChildProcess } from "node:child_process";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { PostImportContext, PostImportPlan, PostProcessorStep } from "./post-processor.js";

/**
 * Isolated plugin host (master TODO 212/213). Third-party plugin code never runs in the server
 * process: each call forks a fresh Node process under the permission model — read access to the
 * plugin file only, no filesystem writes, no child processes or workers, an empty environment (so
 * no secrets), a heap cap, a bounded result read from stdout (no IPC channel into the server)
 * and a hard timeout. A plugin that throws, hangs, exhausts memory, floods output or
 * exits is reported as a failure of that plugin; the core keeps running. Network access is not
 * restricted by Node's permission model, which is why plugins receive no credentials and their
 * output is only ever a plan that Mediarr validates and executes itself. Off-heap memory
 * (Buffers) is bounded only by the timeout; cap the container's memory for a hard limit.
 */
export interface PluginLimits {
  timeoutMs: number;
  maxOldGenerationSizeMb: number;
}
export const DEFAULT_PLUGIN_LIMITS: PluginLimits = { timeoutMs: 5_000, maxOldGenerationSizeMb: 64 };

export type PluginRunResult =
  | { ok: true; value: unknown; durationMs: number }
  | {
      ok: false;
      kind: "timeout" | "crash" | "error";
      message: string;
      durationMs: number;
    };

const RUNNER = fileURLToPath(new URL("./plugin-runner.mjs", import.meta.url));
const MARKER = "\u0000MEDIARR_PLUGIN_RESULT:";
/** Plugin output beyond this is not read: the process is killed and the run fails. */
const MAX_OUTPUT_BYTES = 1024 * 1024;
const resultSchema = z.union([
  z.object({ ok: z.literal(true), value: z.unknown() }),
  z.object({ ok: z.literal(false), message: z.string() }),
]);

export function runPluginIsolated(
  file: string,
  exportName: string,
  input: unknown,
  limits: PluginLimits = DEFAULT_PLUGIN_LIMITS
): Promise<PluginRunResult> {
  const started = Date.now();
  const elapsed = () => Date.now() - started;
  const absolute = path.resolve(file);
  return new Promise((resolve) => {
    let settled = false;
    let output = "";
    let outputBytes = 0;
    let diagnostics = "";
    let child: ChildProcess | undefined;
    const finish = (result: PluginRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      resolve(result);
    };
    const fail = (kind: "timeout" | "crash" | "error", message: string) =>
      finish({ ok: false, kind, message: message.slice(0, 500), durationMs: elapsed() });
    const timer = setTimeout(
      () => fail("timeout", `plugin did not finish within ${limits.timeoutMs} ms`),
      limits.timeoutMs
    );
    try {
      // no IPC channel: the only way back is a bounded read of stdout
      child = spawn(
        process.execPath,
        [
          "--permission",
          `--allow-fs-read=${absolute}`,
          `--allow-fs-read=${RUNNER}`,
          `--max-old-space-size=${limits.maxOldGenerationSizeMb}`,
          RUNNER,
        ],
        { env: {}, stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
      );
    } catch (error) {
      fail("crash", error instanceof Error ? error.message : String(error));
      return;
    }
    child.on("error", (error) => fail("crash", error.message));
    child.stdin?.on("error", () => undefined);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        fail("error", "plugin wrote more output than the host reads");
        return;
      }
      output += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (settled) return;
      outputBytes += chunk.length;
      if (outputBytes > MAX_OUTPUT_BYTES) {
        fail("error", "plugin wrote more output than the host reads");
        return;
      }
      // Native OOM is already fatal, but an OS crash collector can delay close.
      // Retain only a small diagnostic tail; never expose plugin stderr to callers.
      const diagnosticChunk = diagnostics + chunk.toString("utf8");
      diagnostics = diagnosticChunk.slice(-1024);
      if (
        diagnosticChunk.split(/[\r\n]/).some((line) => {
          const fatal = line.indexOf("FATAL ERROR: ");
          return (
            fatal !== -1 &&
            line.includes(
              "Allocation failed - JavaScript heap out of memory",
              fatal + "FATAL ERROR: ".length
            )
          );
        })
      )
        fail("crash", "plugin process exhausted its JavaScript heap");
    });
    // "close" fires after stdout drained, so a written result always wins over the exit
    child.on("close", (code, signal) => {
      const at = output.lastIndexOf(MARKER);
      if (at < 0) {
        fail("crash", `plugin process exited (${signal ?? `code ${code}`}) without a result`);
        return;
      }
      let parsed: z.infer<typeof resultSchema>;
      try {
        parsed = resultSchema.parse(JSON.parse(output.slice(at + MARKER.length).split("\n")[0]!));
      } catch {
        fail("error", "plugin returned a malformed result");
        return;
      }
      if (parsed.ok) finish({ ok: true, value: parsed.value, durationMs: elapsed() });
      else fail("error", parsed.message);
    });
    child.stdin?.end(JSON.stringify({ file: absolute, exportName, input }));
  });
}

/** External post-processor plugins: `*.mjs` files in the owner-configured plugin directory. */
export async function discoverPluginFiles(dir: string | undefined): Promise<string[]> {
  if (!dir) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && /^[A-Za-z0-9._-]{1,100}\.mjs$/.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .map((name) => path.join(dir, name));
}

const stepSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("job"),
      type: z.literal("media.analyze"),
      payload: z.object({ paths: z.array(z.string()).min(1).max(5000) }).strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("outbox"),
      topic: z.enum(["tdarr.scan", "mediaserver.refresh"]),
      payload: z
        .object({ integrationId: z.string().min(1), paths: z.array(z.string()).min(1).max(5000) })
        .strict(),
    })
    .strict(),
]);

/**
 * A plugin may only plan what the built-ins can plan, for this import: Media Truth analysis of
 * imported files, or a Tdarr / media-server handoff of files currently eligible for it, to an
 * enabled integration of the right kind. Anything else is refused, never executed.
 */
export function admitPluginSteps(context: PostImportContext, raw: unknown): PostProcessorStep[] {
  const parsed = z.array(stepSchema).max(20).parse(raw);
  // one step per target: a plugin cannot amplify an import into repeated work
  const seen = new Set<string>();
  const steps = parsed.filter((step) => {
    const key =
      step.kind === "job"
        ? `job:${step.type}`
        : `outbox:${step.topic}:${step.payload.integrationId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const within = (paths: string[], allowed: readonly string[]) =>
    paths.every((p) => allowed.includes(p));
  for (const step of steps) {
    if (step.kind === "job") {
      // during a partial cutover the donor tooling still owns analysis, as for the built-in
      if (context.partialMigration)
        throw new Error("plugin planned analysis while a partial migration owns it");
      if (!within(step.payload.paths, context.importedFiles))
        throw new Error("plugin planned analysis of files outside this import");
      continue;
    }
    const kinds = step.topic === "tdarr.scan" ? ["tdarr"] : ["plex", "jellyfin", "emby"];
    const target = context.integrations.find((row) => row.id === step.payload.integrationId);
    if (!target || !kinds.includes(target.kind))
      throw new Error(`plugin addressed an integration that cannot take ${step.topic}`);
    const allowed =
      step.topic === "tdarr.scan" ? context.handoff.tdarr : context.handoff.mediaServer;
    if (!within(step.payload.paths, allowed))
      throw new Error(`plugin handed off files not eligible for ${step.topic}`);
  }
  return steps;
}

/** Plan with every external plugin in isolation; failures are reported per plugin. */
export async function planExternalPostImport(
  context: PostImportContext,
  files: readonly string[],
  limits: PluginLimits = DEFAULT_PLUGIN_LIMITS
): Promise<PostImportPlan> {
  const plan: PostImportPlan = { steps: [], failed: [] };
  for (const file of files) {
    const processor = `plugin:${path.basename(file, ".mjs")}`;
    const result = await runPluginIsolated(file, "plan", structuredClone(context), limits);
    if (!result.ok) {
      plan.failed.push({ processor, error: `${result.kind}: ${result.message}` });
      continue;
    }
    try {
      for (const step of admitPluginSteps(context, result.value))
        plan.steps.push({ ...step, processor });
    } catch (error) {
      plan.failed.push({
        processor,
        error: `refused plan: ${error instanceof Error ? error.message.slice(0, 300) : String(error)}`,
      });
    }
  }
  return plan;
}
