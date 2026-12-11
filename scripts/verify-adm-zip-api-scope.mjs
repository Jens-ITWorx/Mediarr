import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Defense in depth: keep the vulnerable extraction APIs out of application and package source.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const forbidden = /\b(?:extractAllTo|extractAllToAsync|extractEntryTo)\b/;
const violations = [];
async function walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || ["node_modules", "dist", "coverage", ".git"].includes(entry.name))
      continue;
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) await walk(target);
    else if (/\.[cm]?[jt]sx?$/.test(entry.name) && target !== fileURLToPath(import.meta.url)) {
      if (forbidden.test(await readFile(target, "utf8")))
        violations.push(path.relative(root, target));
    }
  }
}
for (const directory of ["apps", "packages", "scripts"]) await walk(path.join(root, directory));
if (violations.length)
  throw new Error(`Forbidden adm-zip extraction API: ${violations.join(", ")}`);
console.log(
  "adm-zip extraction APIs with known unsafe overwrite behavior are absent from application, package, and script source."
);
