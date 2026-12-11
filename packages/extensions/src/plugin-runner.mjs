// Child-process side of the isolated plugin host (master TODO 212/213). Runs in its own Node
// process under the permission model: it may read only the plugin file, write nothing, spawn
// nothing, and starts with an empty environment. It reads one JSON request from stdin, calls the
// requested export once, writes one marked JSON result line to stdout and exits. There is no IPC
// channel back into the server; the host reads at most a bounded amount of stdout.
import { pathToFileURL } from "node:url";

const MARKER = "\u0000MEDIARR_PLUGIN_RESULT:";
const chunks = [];
let size = 0;
process.stdin.on("data", (chunk) => {
  size += chunk.length;
  if (size > 4 * 1024 * 1024) process.exit(2);
  chunks.push(chunk);
});
process.stdin.on("end", async () => {
  let result;
  try {
    const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const plugin = await import(pathToFileURL(request.file).href);
    const target = plugin[request.exportName] ?? plugin.default?.[request.exportName];
    if (typeof target !== "function") throw new Error(`plugin has no ${request.exportName}() export`);
    result = { ok: true, value: await target(request.input) };
  } catch (error) {
    result = { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  let line;
  try {
    line = MARKER + JSON.stringify(result) + "\n";
  } catch {
    line = MARKER + JSON.stringify({ ok: false, message: "plugin result is not JSON" }) + "\n";
  }
  process.stdout.write(line, () => process.exit(0));
});
