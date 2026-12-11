/**
 * ST031: example titles kept with a custom format, each with the result it should give, re-checked
 * after every change. Pure helpers for adding one and lining saved examples up with the server's
 * latest check.
 */
export interface SavedFormatTest {
  title: string;
  shouldMatch: boolean;
  sizeBytes?: number;
}

export interface FormatTestResult {
  title: string;
  expected: boolean;
  actual: boolean;
  passed: boolean;
}

/** Adds or replaces the example for this title; an empty title adds nothing. */
export function withSavedTest(tests: readonly SavedFormatTest[] | undefined, title: string, shouldMatch: boolean): SavedFormatTest[] {
  const clean = title.trim();
  const rest = (tests ?? []).filter((test) => test.title !== clean);
  return clean ? [...rest, { title: clean, shouldMatch }] : rest;
}

export function withoutSavedTest(tests: readonly SavedFormatTest[] | undefined, title: string): SavedFormatTest[] {
  return (tests ?? []).filter((test) => test.title !== title);
}

/** Each saved example with its latest result, or "unchecked" when the check has not seen it yet. */
export function savedTestRows(
  tests: readonly SavedFormatTest[] | undefined,
  results: readonly FormatTestResult[] | undefined
): Array<SavedFormatTest & { state: "passed" | "failed" | "unchecked" }> {
  return (tests ?? []).map((test) => {
    const result = results?.find((item) => item.title === test.title && item.expected === test.shouldMatch);
    return { ...test, state: result ? (result.passed ? "passed" : "failed") : "unchecked" };
  });
}
