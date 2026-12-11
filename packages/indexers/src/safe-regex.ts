import { RE2, type RE2ExecArray } from "re2-wasm";

export const MAX_CONFIG_REGEX_LENGTH = 512;
export const MAX_CONFIG_REGEX_INPUT = 16 * 1024;

/**
 * re2-wasm keeps every compiled expression in a fixed 16 MB WebAssembly heap and never frees it on
 * its own. Compiling per call (every release scored against custom formats) filled that heap, and
 * from then on every configured regex came back as rejected until a restart. Configured patterns
 * are few, so each is compiled once and kept; the oldest is freed beyond the bound. A rejected
 * pattern is remembered too, so it is not recompiled (and leaked) on every release.
 */
const MAX_COMPILED = 256;
const compiled = new Map<string, RE2 | null>();
function release(expression: RE2 | null | undefined): void {
  try {
    (expression as unknown as { wrapper?: { delete?: () => void } } | null | undefined)?.wrapper?.delete?.();
  } catch {
    // already freed
  }
}
function compile(pattern: string, flags: string): RE2 | null {
  if (pattern.length === 0 || pattern.length > MAX_CONFIG_REGEX_LENGTH) return null;
  if (!/^[gimu]*$/.test(flags)) return null;
  const unicodeFlags = flags.includes("u") ? flags : `${flags}u`;
  const key = `${unicodeFlags}/${pattern}`;
  if (compiled.has(key)) {
    const hit = compiled.get(key)!;
    compiled.delete(key);
    compiled.set(key, hit); // most recently used last
    if (hit) hit.lastIndex = 0; // a global expression is reused: every call starts at the beginning
    return hit;
  }
  let expression: RE2 | null;
  try {
    expression = new RE2(pattern, unicodeFlags);
  } catch {
    expression = null;
  }
  compiled.set(key, expression);
  while (compiled.size > MAX_COMPILED) {
    const oldest = compiled.keys().next().value as string;
    release(compiled.get(oldest));
    compiled.delete(oldest);
  }
  return expression;
}

export function isBoundedRegexValid(pattern: string, flags = ""): boolean {
  return compile(pattern, flags) !== null;
}

/** Linear-time evaluation for configured regexes over bounded untrusted provider text. */
export function boundedRegexExec(
  pattern: string,
  input: string,
  flags = ""
): RE2ExecArray | null {
  if (input.length > MAX_CONFIG_REGEX_INPUT) return null;
  const expression = compile(pattern, flags);
  if (!expression) return null;
  return expression.exec(input);
}

export function boundedRegexTest(pattern: string, input: string, flags = ""): boolean {
  return boundedRegexExec(pattern, input, flags) !== null;
}

/** Null means the expression/input was rejected, distinct from a valid non-match. */
export function boundedRegexTestResult(
  pattern: string,
  input: string,
  flags = ""
): boolean | null {
  if (input.length > MAX_CONFIG_REGEX_INPUT) return null;
  const expression = compile(pattern, flags);
  if (!expression) return null;
  return expression.test(input);
}
