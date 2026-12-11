/**
 * SIGKILL harness child (crash.test.ts). Creates and executes a copy-strategy import plan
 * against a SHARED SQLite journal; the parent kills this process mid-copy with SIGKILL.
 * argv: <dbPath> <sourcePath> <targetPath> <planIdOutFile>
 */
import { writeFileSync } from "node:fs";
import { createSqliteDb } from "@mediarr/database";
import { ImportExecutor } from "./executor.js";
import { planImport } from "./plan.js";
import { testWriteAuthorizer } from "./testing.js";

const [dbPath, sourcePath, targetPath, planIdOut, pidOut] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string,
];
writeFileSync(pidOut, String(process.pid));

const handle = createSqliteDb(dbPath);
const plan = await planImport({
  files: [{ sourcePath, targetPath, role: "media" }],
  policy: { preferHardlink: false, allowReflink: false, allowMove: false }, // force copy
  preserveSource: true,
});
const executor = new ImportExecutor(handle.db, { authorizeWrite: testWriteAuthorizer() });
await executor.createPlan(plan);
writeFileSync(planIdOut, plan.id);
await executor.execute(plan.id); // the parent SIGKILLs us somewhere in here
await handle.destroy();
