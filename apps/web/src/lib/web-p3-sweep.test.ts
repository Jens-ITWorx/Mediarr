import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { untranslatedDisplayLiterals } from "../i18n/source-guard.js";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");
const pagesDir = new URL("../pages/", import.meta.url);
const componentsDir = new URL("../components/", import.meta.url);

/**
 * Audit W13: every page and component renders through the i18n catalog. Exceptions would be
 * listed here with a reason; there are none.
 */
const I18N_PENDING_OWNER = new Set<string>();
const LITERAL_ATTR = /(aria-label|placeholder|title|subtitle|label|emptyText|description|eyebrow)="[A-Z][a-z]/;
const LITERAL_TEXT = />[A-Z][a-z]+(?: [a-z]+){2,}[.…]?</;
function uiSources(): { name: string; source: string }[] {
  const out: { name: string; source: string }[] = [];
  const walk = (dir: URL, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(new URL(`${entry.name}/`, dir), `${prefix}${entry.name}/`);
      else if (entry.name.endsWith(".tsx") && !entry.name.endsWith(".test.tsx"))
        out.push({ name: `${prefix}${entry.name}`, source: readFileSync(new URL(entry.name, dir), "utf8") });
    }
  };
  walk(pagesDir, "pages/");
  walk(componentsDir, "components/");
  return out;
}

describe("audit P3 sweep (web)", { timeout: 60_000 }, () => {
  it("W13: nested display values, helper messages and module labels resolve through the catalog", () => {
    const helpers = readdirSync(new URL("./", import.meta.url))
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .map((name) => ({ name: `lib/${name}`, source: read(`./${name}`) }));
    const findings = [...uiSources(), ...helpers].flatMap(({ name, source }) =>
      untranslatedDisplayLiterals(source, name).map((finding) => `${name}:${finding}`));
    expect(findings).toEqual([]);
  });

  it("W13: the display guard detects nested fallbacks, state notices and eager helper labels", () => {
    const source = 'const eager = t("label.key"); function view() { setNotice("Saved changes."); return t("outer.key", { value: ready ? "All ready" : "Please wait" }); }';
    const findings = untranslatedDisplayLiterals(source, "components/Example.tsx");
    expect(findings).toHaveLength(4);
    expect(untranslatedDisplayLiterals('function view() { return t("outer.key", { title: provider.title, value: t("inner.key"), provider: "TMDB" }); }', "components/Example.tsx")).toEqual([]);
  });

  it("W13: display translation cannot change form protocol values", () => {
    expect(untranslatedDisplayLiterals('function view() { return <option value={t("label.key")}>{t("label.key")}</option>; }', "components/Example.tsx"))
      .toEqual(['1: translated protocol attribute value']);
    expect(untranslatedDisplayLiterals('const request = { op: t("label.key") };', "components/Example.tsx"))
      .toContain('1: translated expression operator');
    expect(untranslatedDisplayLiterals('function view() { return <option value="unmonitored">{t("label.key")}</option>; }', "components/Example.tsx")).toEqual([]);
  });

  it("W14: has no unrouted dead pages", () => {
    const sources = [
      read("../main.tsx"),
      read("../AppShell.tsx"),
      ...readdirSync(pagesDir).map((name) => read(`../pages/${name}`)),
      ...readdirSync(componentsDir)
        .filter((name) => name.endsWith(".tsx"))
        .map((name) => read(`../components/${name}`)),
    ].join("\n");
    for (const removed of ["MusicPage.tsx", "BooksPage.tsx", "AudiobooksPage.tsx"])
      expect(existsSync(new URL(removed, pagesDir)), removed).toBe(false);
    const dead = readdirSync(pagesDir)
      .filter((name) => name.endsWith(".tsx") && !name.endsWith(".test.tsx"))
      .map((name) => name.replace(/\.tsx$/, ""))
      .filter((page) => !sources.includes(`/${page}.js"`));
    expect(dead).toEqual([]);
  });

  it("W16: the Explorer deep-link search survives a StrictMode remount", () => {
    const explorer = read("../pages/ExplorerPage.tsx");
    expect(explorer).toMatch(/sourceRef\.current\?\.close\(\);\s*\/\/[^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*autoStarted\.current = false;/);
  });

  it("W17: page state is written through the router's history, not around it", () => {
    const allowed = new Set<string>();
    const offenders = [
      ...readdirSync(pagesDir).map((name) => ({ name, source: read(`../pages/${name}`) })),
      ...readdirSync(componentsDir)
        .filter((name) => name.endsWith(".tsx"))
        .map((name) => ({ name, source: read(`../components/${name}`) })),
    ]
      .filter(({ name, source }) => !allowed.has(name) && /window\.history\.(replaceState|pushState)/.test(source))
      .map(({ name }) => name);
    expect(offenders).toEqual([]);
    expect(read("./replace-url.ts")).toContain("router.history.replace(");
  });

  it("W21: a frosted bar does not trap the dialogs and phone menu sheets opened inside it", () => {
    // backdrop-filter turns an element into the containing block of its position:fixed descendants.
    // Only full-screen overlays (which are fixed themselves) and the leaf poster chip may blur directly;
    // bars and panels use the `frosted` pseudo-layer from styles.css.
    const sources = [
      { name: "AppShell.tsx", source: read("../AppShell.tsx") },
      { name: "ui/index.tsx", source: read("../components/ui/index.tsx") },
      ...readdirSync(pagesDir).map((name) => ({ name, source: read(`../pages/${name}`) })),
      ...readdirSync(componentsDir)
        .filter((name) => name.endsWith(".tsx"))
        .map((name) => ({ name, source: read(`../components/${name}`) })),
    ];
    const offenders = sources.flatMap(({ name, source }) =>
      source
        .split("\n")
        .filter((line) => /backdrop-blur/.test(line) && !/\bfixed\b/.test(line) && !/drop-shadow-sm backdrop-blur-\[2px\]/.test(line))
        .map((line) => `${name}: ${line.trim().slice(0, 80)}`)
    );
    expect(offenders).toEqual([]);
    expect(read("../styles.css")).toMatch(/\.frosted::before \{[^}]*backdrop-filter/);
  });

  it("MA077: touch rows that scroll sideways keep 16px clear of the edge swipe", () => {
    const css = read("../styles.css");
    expect(css).toMatch(/@media \(pointer: coarse\) \{\s*\.edge-safe-row \{\s*padding-inline: 1rem;/);
    expect(css).toMatch(/@media \(max-width: 639px\) and \(pointer: coarse\) \{[^@]*\.chip-row-scroll \{\s*padding-inline-start: 1rem;/);
    expect(read("../pages/ArtistDetailPage.tsx")).toContain("edge-safe-row mt-3 overflow-x-auto");
  });

  it("W19: icon size utilities are not overridden", () => {
    const icon = read("../components/UiIcon.tsx");
    expect(icon).not.toMatch(/fontSize/);
    const css = read("../styles.css");
    const layered = css.indexOf("@layer base {\n  .material-symbols-outlined");
    expect(layered).toBeGreaterThan(-1);
    expect(css.split(".material-symbols-outlined {").length).toBe(2);
  });

  it("W13: the shell, every page and every component carry no literal UI text", () => {
    const shell = read("../AppShell.tsx");
    expect(shell).not.toMatch(/\blabel: "/);
    expect(shell).not.toMatch(/ariaLabel: "/);
    expect(shell).not.toMatch(/aria-label="[A-Z]/);
    const offenders = uiSources()
      .filter(({ name }) => !I18N_PENDING_OWNER.has(name.split("/").pop()!))
      .filter(({ source }) => LITERAL_ATTR.test(source) || LITERAL_TEXT.test(source))
      .map(({ name, source }) => `${name}: ${(source.match(LITERAL_ATTR) ?? source.match(LITERAL_TEXT))![0]}`);
    expect(offenders).toEqual([]);
  });
});
