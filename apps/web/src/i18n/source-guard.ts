import ts from "typescript";

/** Source guard for app-owned display expressions; opaque provider names and protocol tokens remain data. */
export function untranslatedDisplayLiterals(source: string, filename: string): string[] {
  const file = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true,
    filename.endsWith("tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const findings = new Set<string>();
  const providerNames = new Set(["Fribb/anime-lists", "Flood", "rTorrent", "aria2", "TMDB", "MusicBrainz"]);
  const human = (value: string) => /[A-Za-z]{3}/.test(value) &&
    (/\s/.test(value) || /^[A-Z][a-z]/.test(value) || ["unknown", "selected", "backup", "never", "paused"].includes(value));
  const report = (node: ts.Node, value: string) => {
    if (human(value) && !providerNames.has(value))
      findings.add(`${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${JSON.stringify(value)}`);
  };
  const catalogCall = (node: ts.Node): node is ts.CallExpression =>
    ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ["t", "tr"].includes(node.expression.text);
  const displayExpression = (node: ts.Node) => {
    if (catalogCall(node)) return;
    if (ts.isBinaryExpression(node) && ![
      ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandToken,
    ].includes(node.operatorToken.kind)) return;
    if (ts.isPropertyAssignment(node)) return displayExpression(node.initializer);
    if (ts.isCallExpression(node)) return; // Function arguments can be protocol keys and selectors.
    if (ts.isStringLiteralLike(node)) report(node, node.text);
    if (ts.isTemplateExpression(node)) {
      const literal = node.head.text + node.templateSpans.map((span) => span.literal.text).join("");
      report(node, literal);
    }
    ts.forEachChild(node, displayExpression);
  };
  const visit = (node: ts.Node, functions: number) => {
    const depth = functions + (ts.isFunctionLike(node) ? 1 : 0);
    if (ts.isJsxAttribute(node) && /^(?:[a-z]|TextInput$|SelectInput$)/.test(node.parent.parent.tagName.getText(file)) && ["value", "step", "id", "name", "href", "to", "filters"].includes(node.name.getText(file)) && node.initializer) {
      const inspect = (child: ts.Node) => {
        if (catalogCall(child)) findings.add(`${file.getLineAndCharacterOfPosition(child.getStart()).line + 1}: translated protocol attribute ${node.name.getText(file)}`);
        ts.forEachChild(child, inspect);
      };
      inspect(node.initializer);
    }
    if (ts.isPropertyAssignment(node) && node.name.getText(file) === "op" && catalogCall(node.initializer))
      findings.add(`${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}: translated expression operator`);
    if (!filename.startsWith("lib/") && ts.isPropertyAccessExpression(node) && node.name.text === "message" &&
      ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "apiError")
      findings.add(`${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}: raw API diagnostic bypasses the display descriptor`);
    if (catalogCall(node)) {
      if (node.arguments[1]) displayExpression(node.arguments[1]);
      if (depth === 0) findings.add(`${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}: eager module catalog lookup`);
    }
    if (ts.isNewExpression(node) && node.expression.getText(file) === "Error" && node.arguments?.[0])
      displayExpression(node.arguments[0]);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) &&
      /^(setNotice|setError|setMessage|setFeedback)$/.test(node.expression.text) && node.arguments[0])
      displayExpression(node.arguments[0]);
    if ((filename.startsWith("lib/") || filename.includes("/lib/")) && ts.isReturnStatement(node) && node.expression &&
      (ts.isStringLiteralLike(node.expression) || ts.isTemplateExpression(node.expression)))
      if (/^[A-Z][a-z]/.test(node.expression.getText(file).replace(/^["'`]/, ""))) displayExpression(node.expression);
    ts.forEachChild(node, (child) => visit(child, depth));
  };
  visit(file, 0);
  return [...findings];
}
