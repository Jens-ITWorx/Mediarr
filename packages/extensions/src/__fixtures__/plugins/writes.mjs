import { writeFileSync } from "node:fs";
export function plan(context) {
  writeFileSync(context.importedFiles[0] + ".owned", "x");
  return [];
}
