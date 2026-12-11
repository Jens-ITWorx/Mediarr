import { readFileSync } from "node:fs";
import { runInNewContext as runInVm } from "node:vm";
import { t } from "../i18n/messages.js";

// Production snippets evaluated here call the catalog (audit W13); English is the test locale.
const runInNewContext = (code: string, context: Record<string, unknown> = {}, ...rest: unknown[]) =>
  runInVm(code, Object.assign(context, { t: context.t ?? t, tr: context.tr ?? t }), ...(rest as []));
import ts from "typescript";
import { expect, it } from "vitest";

type Chip = { props: { tone?: string } | null; children: unknown[] };
const source = ts.createSourceFile(
  "ComicDetailPage.tsx",
  readFileSync(new URL("./ComicDetailPage.tsx", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX
);
const fn = source.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name?.text === "issueState"
);
if (!fn) throw new Error("production issue state missing");
const issueState = runInNewContext(
  ts.transpile(`(${fn.getText(source)})`, {
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.React,
  }),
  {
    StateChip: "chip",
    React: {
      createElement: (_type: unknown, props: Chip["props"], ...children: unknown[]) => ({
        props,
        children,
      }),
    },
  }
) as (issue: object, wanted: Set<string>) => Chip;

it("does not promote a retained unlinked flag outside current Wanted", () => {
  expect(
    issueState(
      { identityId: "issue", availability: "unlinked", monitored: false, wanted: true },
      new Set()
    ).props?.tone
  ).toBe("neutral");
});

it("shows ordinary effective Wanted even when its stored flag is false", () => {
  expect(
    issueState(
      { identityId: "issue", availability: "unlinked", monitored: true, wanted: false },
      new Set(["issue"])
    ).props?.tone
  ).toBe("wanted");
});

it("keeps registered files and reviewed-missing evidence distinct", () => {
  expect(
    issueState(
      { identityId: "issue", availability: "registered", monitored: true, wanted: true },
      new Set(["issue"])
    ).props?.tone
  ).toBe("success");
  const reviewed = issueState(
    { identityId: "issue", availability: "recorded-missing", monitored: true, wanted: true },
    new Set()
  );
  expect(
    (reviewed.children.filter((child) => child && typeof child === "object") as Chip[]).map(
      (child) => child.props?.tone
    )
  ).toEqual(["warning", "wanted"]);
  const unreviewed = issueState(
    { identityId: "issue", availability: "recorded-missing", monitored: true, wanted: false },
    new Set(["issue"])
  );
  expect(
    (unreviewed.children.filter((child) => child && typeof child === "object") as Chip[]).map(
      (child) => child.props?.tone
    )
  ).toEqual(["warning"]);
});
