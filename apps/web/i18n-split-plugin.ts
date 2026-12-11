import { readFileSync } from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";

/**
 * MA046 (fixed startup budget): the English catalog in `src/i18n/messages.ts` is one object of
 * ~15,000 messages, but Start needs about a tenth of them. In a production build this plugin hands
 * every message to the modules that use it, so a lazy page's text travels in that page's chunk:
 *
 * - each message becomes its own tiny module that writes it into the shared catalog object;
 * - every source module imports the messages it names (exact keys, `prefix.${x}` templates and
 *   literals ending in "." name every key under that prefix; keys in type-only imports count too),
 *   so a message is registered before the code that renders it runs;
 * - `messages.ts` keeps `t()`, its spreads (API and success messages) and the same catalog object.
 *
 * The Dutch catalog is still awaited before the first render; it is cut in two chunks loaded in
 * parallel so no single chunk exceeds the per-chunk budget. Development and tests use the source
 * catalogs unchanged.
 */
const CATALOG_ID = "virtual:mediarr-i18n/catalog";
const KEY_PREFIX = "virtual:mediarr-i18n/key/";
/** keeps a key such as `artistProfile.less` from looking like a stylesheet */
const KEY_SUFFIX = ".js";
const NL_PART_PREFIX = "virtual:mediarr-i18n/nl-part/";
const NL_PARTS = 2;

interface ParsedCatalog {
  /** source text before the object's first entry, e.g. `const en = {` */
  head: string;
  /** source text after the object's last entry */
  tail: string;
  entries: Map<string, string>;
  spreads: string[];
}

const ENTRY_KEY = /^ {2}"([^"\\]+)":/;
const ENTRY = /^ {2}"([^"\\]+)":\s*("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'),[ \t]*$/gm;
const SPREAD = /^ {2}\.\.\.([A-Za-z_$][\w$]*),[ \t]*$/gm;

/** Parses `<marker> {` … `}` of a flat catalog of string literals; anything unexpected fails the build. */
export function parseCatalog(source: string, marker: string): ParsedCatalog {
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`i18n split: ${marker} not found`);
  const open = start + marker.length;
  const close = source.indexOf("\n}", open);
  if (close < 0) throw new Error("i18n split: catalog end not found");
  const body = source.slice(open, close + 1);
  const entries = new Map<string, string>();
  for (const match of body.matchAll(ENTRY)) entries.set(match[1]!, match[2]!);
  const spreads = [...body.matchAll(SPREAD)].map((match) => match[1]!);
  const declared = body.split("\n").filter((line) => ENTRY_KEY.test(line)).length;
  if (declared !== entries.size) throw new Error(`i18n split: parsed ${entries.size} of ${declared} catalog entries`);
  const leftover = body.replace(ENTRY, "").replace(SPREAD, "").replace(/^\s*\/\/.*$/gm, "").trim();
  if (leftover) throw new Error(`i18n split: unexpected catalog content: ${leftover.slice(0, 120)}`);
  return { head: source.slice(0, open), tail: source.slice(close + 1), entries, spreads };
}

const LITERAL = /(["'`])([A-Za-z][\w.-]*)(\1|\$\{)/g;

/**
 * The catalog keys a module names: exact keys, and every key under a `prefix.` or `prefix.${…}`.
 * `sortedKeys` must be sorted by code unit (`[...keys].sort()`).
 */
export function keysNamedIn(code: string, sortedKeys: readonly string[], known: ReadonlySet<string>): Set<string> {
  const found = new Set<string>();
  for (const match of code.matchAll(LITERAL)) {
    const text = match[2]!;
    if (match[3] === "${" || text.endsWith(".")) {
      if (!text.includes(".")) continue;
      let low = 0;
      let high = sortedKeys.length;
      while (low < high) {
        const middle = (low + high) >> 1;
        if (sortedKeys[middle]! < text) low = middle + 1;
        else high = middle;
      }
      for (let index = low; index < sortedKeys.length && sortedKeys[index]!.startsWith(text); index += 1) found.add(sortedKeys[index]!);
    } else if (known.has(text)) found.add(text);
  }
  return found;
}

const TYPE_IMPORT = /import\s+type\s+[^;]*?\sfrom\s+["']([^"']+)["']|import\s*\{[^}]*\btype\s[^}]*\}\s*from\s+["']([^"']+)["']/g;

export function i18nSplit(): Plugin {
  let messagesFile = "";
  let nlFile = "";
  let english: ParsedCatalog | null = null;
  let dutch: ParsedCatalog | null = null;
  let keys: string[] = [];
  let known = new Set<string>();
  const sourceCache = new Map<string, string>();
  const readSource = (file: string) => {
    let code = sourceCache.get(file);
    if (code === undefined) {
      try {
        code = readFileSync(file, "utf8");
      } catch {
        code = "";
      }
      sourceCache.set(file, code);
    }
    return code;
  };
  const normal = (id: string) => path.resolve(id.split("?")[0]!);

  return {
    name: "mediarr-i18n-split",
    apply: "build",
    enforce: "pre",
    configResolved(config) {
      messagesFile = path.resolve(config.root, "src/i18n/messages.ts");
      nlFile = path.resolve(config.root, "src/i18n/nl.ts");
      english = parseCatalog(readFileSync(messagesFile, "utf8"), "\nconst en = {");
      dutch = parseCatalog(readFileSync(nlFile, "utf8"), "= {");
      keys = [...english.entries.keys()].sort();
      known = new Set(keys);
    },
    resolveId(id) {
      if (id === CATALOG_ID || id.startsWith(KEY_PREFIX) || id.startsWith(NL_PART_PREFIX)) return `\0${id}`;
      return null;
    },
    load(id) {
      if (!id.startsWith("\0virtual:mediarr-i18n/")) return null;
      const name = id.slice(1);
      if (name === CATALOG_ID) return "export const catalog = {};\n";
      if (name.startsWith(KEY_PREFIX)) {
        const key = decodeURIComponent(name.slice(KEY_PREFIX.length, -KEY_SUFFIX.length));
        const value = english!.entries.get(key);
        if (value === undefined) throw new Error(`i18n split: unknown key ${key}`);
        return `import { catalog } from ${JSON.stringify(CATALOG_ID)};\ncatalog[${JSON.stringify(key)}] = ${value};\n`;
      }
      if (name.startsWith(NL_PART_PREFIX)) {
        const part = Number(name.slice(NL_PART_PREFIX.length));
        const all = [...dutch!.entries];
        const size = Math.ceil(all.length / NL_PARTS);
        const slice = all.slice(part * size, (part + 1) * size);
        return `export default {\n${slice.map(([key, value]) => `  ${JSON.stringify(key)}: ${value},`).join("\n")}\n};\n`;
      }
      return null;
    },
    async transform(code, id) {
      if (id.startsWith("\0") || id.includes("/node_modules/") || id.includes("\\node_modules\\")) return null;
      const file = normal(id);
      if (!/\.(?:[cm]?[jt]sx?)$/.test(file)) return null;
      if (file === messagesFile) {
        const object = english!;
        const assign = `Object.assign(__mediarrCatalog, {${object.spreads.map((name) => `...${name}`).join(", ")}})`;
        const head = object.head.slice(0, -1); // drop the "{" of the literal
        return {
          code: `import { catalog as __mediarrCatalog } from ${JSON.stringify(CATALOG_ID)};\n${head}${assign}${object.tail.replace(/^\n?\}/, "")}`,
          // generated in place of the catalog literal: no mapping back to its lines
          map: { mappings: "" },
        };
      }
      if (file === nlFile) {
        const object = dutch!;
        const parts = Array.from({ length: NL_PARTS }, (_, part) => `import(${JSON.stringify(`${NL_PART_PREFIX}${part}`)})`);
        const head = object.head.slice(0, -1);
        return {
          code:
            `const __mediarrNlParts = await Promise.all([${parts.join(", ")}]);\n` +
            `${head}Object.assign({${object.spreads.map((name) => `...${name}`).join(", ")}}, ...__mediarrNlParts.map((part) => part.default))${object.tail.replace(/^\n?\}/, "")}`,
          // generated in place of the catalog literal: no mapping back to its lines
          map: { mappings: "" },
        };
      }
      const named = keysNamedIn(code, keys, known);
      for (const match of code.matchAll(TYPE_IMPORT)) {
        const specifier = match[1] ?? match[2]!;
        if (!specifier.startsWith(".")) continue;
        const resolved = await this.resolve(specifier, id);
        if (!resolved || resolved.external || resolved.id.startsWith("\0")) continue;
        const typeSource = normal(resolved.id);
        // the catalogs themselves name every key; a `type MessageKey` import names none of them
        if (typeSource === messagesFile || typeSource === nlFile) continue;
        for (const key of keysNamedIn(readSource(typeSource), keys, known)) named.add(key);
      }
      if (named.size === 0) return null;
      // appended, so every original line keeps its position (and its source map)
      const imports = [...named].sort().map((key) => `import ${JSON.stringify(KEY_PREFIX + encodeURIComponent(key) + KEY_SUFFIX)};`);
      return { code: `${code}\n${imports.join("\n")}\n`, map: null };
    },
  };
}
