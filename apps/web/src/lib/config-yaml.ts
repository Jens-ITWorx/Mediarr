/**
 * FE085: the configuration export as readable YAML (secrets stay `$secretRef` references, exactly as
 * in the JSON export) and a line comparison with an earlier YAML export, so changes are visible and
 * the file can live in the owner's own version control. Pure functions; no YAML parser is needed
 * because the comparison works on the stable, sorted text this writer produces.
 */

const PLAIN = /^[A-Za-z_][A-Za-z0-9_.\-/ ]*$/;
const RESERVED = /^(true|false|null|yes|no|on|off|~|-?\d+(\.\d+)?([eE][-+]?\d+)?)$/i;

function scalar(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  const text = String(value);
  if (text !== "" && PLAIN.test(text) && !RESERVED.test(text) && !/\s$/.test(text) && !text.includes(": ")) return text;
  return JSON.stringify(text);
}

function key(name: string): string {
  return PLAIN.test(name) && !RESERVED.test(name) && !name.includes(" ") ? name : JSON.stringify(name);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

function lines(value: unknown, indent: string): string[] {
  if (Array.isArray(value)) {
    if (value.length === 0) return [`${indent}[]`];
    return value.flatMap((item) => {
      if (isRecord(item) || Array.isArray(item)) {
        const inner = lines(item, `${indent}  `);
        if (inner.length === 0) return [`${indent}- {}`];
        return [`${indent}- ${inner[0]!.trimStart()}`, ...inner.slice(1)];
      }
      return [`${indent}- ${scalar(item)}`];
    });
  }
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .sort()
      .filter((name) => value[name] !== undefined);
    if (entries.length === 0) return [`${indent}{}`];
    return entries.flatMap((name) => {
      const child = value[name];
      if ((isRecord(child) && Object.keys(child).length > 0) || (Array.isArray(child) && child.length > 0))
        return [`${indent}${key(name)}:`, ...lines(child, `${indent}  `)];
      if (isRecord(child)) return [`${indent}${key(name)}: {}`];
      if (Array.isArray(child)) return [`${indent}${key(name)}: []`];
      return [`${indent}${key(name)}: ${scalar(child)}`];
    });
  }
  return [`${indent}${scalar(value)}`];
}

/** YAML text for a JSON-compatible value, keys sorted so two exports compare line by line. */
export function toReadableYaml(value: unknown, header?: string): string {
  const body = lines(value, "").join("\n");
  return `${header ? `${header.split("\n").map((line) => `# ${line}`).join("\n")}\n` : ""}${body}\n`;
}

export interface LineDiff {
  added: string[];
  removed: string[];
  unchanged: number;
}

/** Lines only in the new or only in the old export (comments and blank lines ignored). */
export function yamlLineDiff(previous: string, next: string): LineDiff {
  const relevant = (text: string) =>
    text
      .split(/\r?\n/)
      .map((line) => line.replace(/\s+$/, ""))
      .filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#"));
  const count = (list: string[]) => {
    const map = new Map<string, number>();
    for (const line of list) map.set(line, (map.get(line) ?? 0) + 1);
    return map;
  };
  const before = relevant(previous);
  const after = relevant(next);
  const beforeCount = count(before);
  const afterCount = count(after);
  const added: string[] = [];
  const removed: string[] = [];
  const seenAfter = new Map<string, number>();
  for (const line of after) {
    const seen = (seenAfter.get(line) ?? 0) + 1;
    seenAfter.set(line, seen);
    if (seen > (beforeCount.get(line) ?? 0)) added.push(line);
  }
  const seenBefore = new Map<string, number>();
  for (const line of before) {
    const seen = (seenBefore.get(line) ?? 0) + 1;
    seenBefore.set(line, seen);
    if (seen > (afterCount.get(line) ?? 0)) removed.push(line);
  }
  return { added, removed, unchanged: after.length - added.length };
}

/** A quick guard: a file that does not look like one of our YAML exports is not compared. */
export const looksLikeConfigYaml = (text: string): boolean =>
  /^(#.*\n)*[A-Za-z"][^\n]*:/.test(text.replace(/\r\n/g, "\n")) && !text.trimStart().startsWith("{");
