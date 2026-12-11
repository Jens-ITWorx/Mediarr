import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import ts from "typescript";

const src = join(dirname(fileURLToPath(import.meta.url)), "..");

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(name) && !name.includes(".test.") ? [path] : [];
  });
}

// Native-title baseline: 77fb2f520a6f18ba3bd1d7aafb7ceead291335b4, counted with nativeTitles below.
const BASE = { button: 92, input: 189, select: 49, title: 226, mono: 99 };

const offenders = (pattern: RegExp) =>
  sources(src).filter((path) => pattern.test(readFileSync(path, "utf8"))).map((path) => relative(src, path));

/** Debt is frozen here: these may only go down. Lower the number when you migrate one. */
const count = (pattern: RegExp) =>
  sources(src).reduce((total, path) => total + (readFileSync(path, "utf8").match(pattern)?.length ?? 0), 0);

/** Only DOM attributes and known forwarding controls create native title tooltips.
 * PageHeader/WorkspaceDialog/PosterCard title props are visible content, not this debt. */
const TITLE_FORWARDERS = new Set(["Button", "Link", "TextInput", "ChoiceInput", "FileInput", "SelectInput", "SecretInput"]);
function nativeTitles(source: string, name: string): number {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, name.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let total = 0;
  const visit = (node: ts.Node) => {
    if (ts.isJsxAttribute(node) && node.name.getText(file) === "title") {
      const tag = node.parent.parent;
      if (ts.isJsxOpeningElement(tag) || ts.isJsxSelfClosingElement(tag)) {
        const name = tag.tagName.getText(file);
        if (/^[a-z]/.test(name) || TITLE_FORWARDERS.has(name)) total++;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return total;
}

describe("interface foundations", { timeout: 60_000 }, () => {
  it("counts native title tooltips and forwarded titles without counting visible headings", () => {
    expect(nativeTitles('<><button title="Native"/><Button title="Forwarded"/><Link title="Forwarded" to="/"/><WorkspaceDialog title="Heading"/><PageHeader title="Heading"/><PosterCard title="Title"/></>', "sample.tsx")).toBe(3);
  });

  it("uses one token per radius and tracking role", () => {
    expect(offenders(/\brounded(-[tblr]{1,2})?-\[\d/)).toEqual([]);
    expect(offenders(/\btracking-(\[0|wide|wider|widest)/)).toEqual([]);
  });

  it("keeps uppercase for section labels", () => {
    expect(offenders(/["`\s]text-(meta|ui|body|title)\b[^"`\n]*\buppercase\b|\buppercase\b[^"`\n]*\btext-(meta|ui|body|title)\b/)).toEqual([]);
  });

  it("offers four button variants", () => {
    expect(offenders(/variant="default"/)).toEqual([]);
  });

  it("does not grow raw controls, native titles or monospace", () => {
    expect(count(/<button\b/g)).toBeLessThanOrEqual(BASE.button);
    expect(count(/<input\b/g)).toBeLessThanOrEqual(BASE.input);
    expect(count(/<select\b/g)).toBeLessThanOrEqual(BASE.select);
    expect(sources(src).reduce((total, path) => total + nativeTitles(readFileSync(path, "utf8"), path), 0)).toBeLessThanOrEqual(BASE.title);
    expect(count(/\bfont-mono\b/g)).toBeLessThanOrEqual(BASE.mono);
  });

  it("sizes text through the type scale, never with pixel values", () => {
    expect(offenders(/\btext-\[\d/)).toEqual([]);
  });

  it("asks for confirmation in the app's own dialog", () => {
    const guard = /\bwindow\.(confirm|alert|prompt)\(/;
    expect(offenders(guard)).toEqual([]);
  });

  it("translates label and value pairs", () => {
    // The source guard reads calls and JSX; literal first elements of pairs slipped past it.
    expect(offenders(/^\s*\["[A-Z][a-z]+", /m)).toEqual([]);
  });

  it("defines every token the interface uses", () => {
    const css = readFileSync(join(src, "styles.css"), "utf8");
    for (const token of ["text-label", "text-meta", "text-ui", "text-body", "text-title", "text-heading", "radius-control", "radius-panel", "tracking-label"])
      expect(css).toContain(`--${token}:`);
  });
});
