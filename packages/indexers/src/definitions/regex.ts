import vm from "node:vm";
import {
  boundedRegexExec,
  boundedRegexReplace,
  expandReplacement,
  isBoundedRegexValid,
  MAX_CONFIG_REGEX_LENGTH,
} from "../safe-regex.js";

/**
 * Regular expressions inside imported definitions are written for .NET. RE2 (linear time) runs
 * them wherever it can. A pattern that needs lookaround or another construct RE2 lacks runs in
 * V8 instead, on short input and under a hard time limit that interrupts a runaway match, so an
 * imported definition can never hang the server. A pattern that hits the limit is switched off.
 */

const MAX_NATIVE_INPUT = 4096;
const NATIVE_TIMEOUT_MS = 100;
const MAX_MATCHES = 500;

/** .NET Unicode block names → the script name RE2 and JavaScript know. */
const SCRIPTS: Record<string, string> = {
  IsCyrillic: "Cyrillic",
  IsCJKUnifiedIdeographs: "Han",
  IsHiragana: "Hiragana",
  IsKatakana: "Katakana",
  IsHangulSyllables: "Hangul",
  IsGreek: "Greek",
  IsGreekandCoptic: "Greek",
  IsArabic: "Arabic",
  IsHebrew: "Hebrew",
  IsThai: "Thai",
};

function translateBlocks(pattern: string): string {
  return pattern.replace(/\\([pP])\{(Is\w+)\}/g, (whole, kind: string, name: string) =>
    SCRIPTS[name] ? `\\${kind}{${SCRIPTS[name]}}` : whole
  );
}

interface NativePattern {
  source: string;
  flags: string;
}

/** The same pattern for V8; null when it cannot be expressed there either. */
function nativePattern(pattern: string): NativePattern | null {
  if (pattern.length === 0 || pattern.length > MAX_CONFIG_REGEX_LENGTH) return null;
  let source = pattern;
  let flags = "g";
  const inline = /^\(\?([ims]+)\)/.exec(source);
  if (inline) {
    flags += [...new Set(inline[1]!)].join("");
    source = source.slice(inline[0].length);
  }
  if (/\\[pP]\{/.test(source)) {
    flags += "u";
    source = source
      .replace(/\\([pP])\{(Cyrillic|Han|Hiragana|Katakana|Hangul|Greek|Arabic|Hebrew|Thai)\}/g, "\\$1{Script=$2}")
      // the "u" flag refuses needless escapes that .NET accepts
      .replace(/\\([ !"#%&',:;<=>@_`~])/g, "$1");
  }
  try {
    new RegExp(source, flags);
    return { source, flags };
  } catch {
    return null;
  }
}

type Match = { index: number; groups: (string | undefined)[]; named: Record<string, string | undefined> };

const sandbox = vm.createContext(Object.assign(Object.create(null) as object, { job: null }));
// Constant code: the pattern and the text only ever enter as data.
const runner = new vm.Script(`(() => {
  const { source, flags, input, limit } = job;
  const expression = new RegExp(source, flags);
  const out = [];
  let match;
  while (out.length < limit && (match = expression.exec(input))) {
    out.push([match.index, Array.from(match), { ...match.groups }]);
    if (match[0] === "") expression.lastIndex++;
  }
  return JSON.stringify(out);
})()`);

const switchedOff = new Set<string>();

function nativeMatches(pattern: string, input: string, limit: number): Match[] | null {
  if (input.length > MAX_NATIVE_INPUT || switchedOff.has(pattern)) return null;
  const compiled = nativePattern(pattern);
  if (!compiled) return null;
  (sandbox as { job: unknown }).job = { ...compiled, input, limit };
  try {
    const raw = runner.runInContext(sandbox, { timeout: NATIVE_TIMEOUT_MS }) as string;
    return (JSON.parse(raw) as [number, (string | null)[], Record<string, string>][]).map(([index, groups, named]) => ({
      index,
      groups: groups.map((group) => group ?? undefined),
      named,
    }));
  } catch {
    if (switchedOff.size < 256) switchedOff.add(pattern);
    return null;
  } finally {
    (sandbox as { job: unknown }).job = null;
  }
}

/** True when the pattern can run, linearly or under the time limit. */
export function definitionRegexValid(pattern: string): boolean {
  const translated = translateBlocks(pattern);
  return isBoundedRegexValid(translated) || nativePattern(translated) !== null;
}

/** The groups of the first match, or null without one (or when the pattern or text is refused). */
export function definitionRegexExec(pattern: string, input: string): (string | undefined)[] | null {
  const translated = translateBlocks(pattern);
  if (isBoundedRegexValid(translated)) {
    const match = boundedRegexExec(translated, input);
    return match ? Array.from(match) : null;
  }
  return nativeMatches(translated, input, 1)?.[0]?.groups ?? null;
}

/** Replaces every match; null when the pattern or text is refused, so callers keep the original. */
export function definitionRegexReplace(pattern: string, input: string, replacement: string): string | null {
  const translated = translateBlocks(pattern);
  if (isBoundedRegexValid(translated)) return boundedRegexReplace(translated, input, replacement);
  const found = nativeMatches(translated, input, MAX_MATCHES);
  if (!found) return null;
  let out = "";
  let last = 0;
  for (const match of found) {
    out += input.slice(last, match.index) + expandReplacement(replacement, match.groups, match.named);
    last = match.index + (match.groups[0]?.length ?? 0);
  }
  return out + input.slice(last);
}
