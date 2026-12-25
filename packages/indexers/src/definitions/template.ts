import { definitionRegexReplace, definitionRegexValid } from "./regex.js";

/**
 * Clean-room interpreter for the Go-template subset that Cardigann-v11-compatible definitions use
 * (ADR 0002). Written from the template language's public semantics, not from Prowlarr/Jackett
 * code. Supported:
 *
 * - values: `.Keywords`, `.Query.<Name>`, `.Config.<name>`, `.Categories`, `.Result.<field>`,
 *   `.Today.Year|Month|Day`, `.True`, `.False`, `.` (inside `range`), string and number literals
 * - actions: `{{ if X }}…{{ else if Y }}…{{ else }}…{{ end }}`, `{{ range .Categories }}…{{ end }}`,
 *   comments `{{/* … *\/}}`, whitespace trimming `{{-` / `-}}`
 * - functions: `and`, `or`, `not`, `eq`, `ne`, `join LIST SEP`, `re_replace INPUT PATTERN REPL`,
 *   and parenthesised sub-expressions
 *
 * Everything else (pipelines `|`, variables `$x :=`, `with`, `printf`, …) is rejected while
 * parsing with the construct NAMED, so an imported definition fails validation loudly instead of
 * silently rendering the wrong request.
 */

export class TemplateError extends Error {
  constructor(readonly construct: string, message: string) {
    super(message);
    this.name = "TemplateError";
  }
}

export type TemplateValue = string | number | boolean | string[];

export interface TemplateContext {
  keywords: string;
  query: Record<string, unknown>;
  config: Record<string, string>;
  categories: string[];
  result?: Record<string, string | null>;
  today?: Date;
}

type Expr =
  | { kind: "field"; path: string[] }
  | { kind: "dot" }
  | { kind: "literal"; value: string | number }
  | { kind: "call"; fn: string; args: Expr[] };

type Node =
  | { kind: "text"; value: string }
  | { kind: "output"; expr: Expr }
  | { kind: "if"; branches: { cond: Expr; body: Node[] }[]; otherwise: Node[] }
  | { kind: "range"; expr: Expr; body: Node[]; otherwise: Node[] };

const FUNCTIONS = new Set(["and", "or", "not", "eq", "ne", "join", "re_replace"]);
const ROOTS = new Set(["Keywords", "Query", "Config", "Categories", "Result", "Today", "True", "False"]);

interface RawAction {
  text: string;
  action: string | null;
}

function lex(source: string): RawAction[] {
  const out: RawAction[] = [];
  let pos = 0;
  let trimNext = false;
  while (pos < source.length) {
    const open = source.indexOf("{{", pos);
    let text = open === -1 ? source.slice(pos) : source.slice(pos, open);
    if (trimNext) text = text.replace(/^\s+/, "");
    trimNext = false;
    if (open === -1) {
      out.push({ text, action: null });
      break;
    }
    const close = source.indexOf("}}", open + 2);
    if (close === -1) throw new TemplateError("{{", 'unterminated template action "{{"');
    let inner = source.slice(open + 2, close);
    if (inner.startsWith("-") && /^-\s/.test(inner)) {
      text = text.replace(/\s+$/, "");
      inner = inner.slice(1);
    }
    if (/\s-$/.test(inner)) {
      trimNext = true;
      inner = inner.slice(0, -1);
    }
    out.push({ text, action: inner.trim() });
    pos = close + 2;
  }
  return out;
}

function tokenize(action: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < action.length) {
    const ch = action[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push(ch);
      i++;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      while (j < action.length && action[j] !== '"') j += action[j] === "\\" ? 2 : 1;
      if (j >= action.length) throw new TemplateError('"', "unterminated string literal in template");
      tokens.push(action.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (ch === "`") {
      const j = action.indexOf("`", i + 1);
      if (j === -1) throw new TemplateError("`", "unterminated raw string literal in template");
      tokens.push(action.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    let j = i;
    while (j < action.length && !/[\s()]/.test(action[j]!)) j++;
    tokens.push(action.slice(i, j));
    i = j;
  }
  return tokens;
}

function unquote(token: string): string {
  if (token.startsWith("`")) return token.slice(1, -1);
  try {
    return JSON.parse(token) as string;
  } catch {
    // Go escapes that JSON lacks (e.g. "\." inside a regex) keep their backslash
    return token.slice(1, -1).replace(/\\"/g, '"');
  }
}

function parseExpr(action: string): Expr {
  const outsideStrings = action.replace(/"(?:\\.|[^"\\])*"|`[^`]*`/g, "");
  if (outsideStrings.includes("|")) {
    throw new TemplateError("|", 'unsupported template pipeline "|"');
  }
  if (/(^|[\s(])\$/.test(outsideStrings)) {
    throw new TemplateError("$", "unsupported template variables ($)");
  }
  const tokens = tokenize(action);
  let pos = 0;
  const term = (): Expr => {
    const token = tokens[pos++];
    if (token === undefined) throw new TemplateError(action, `incomplete template expression "${action}"`);
    if (token === "(") {
      const inner = command(")");
      if (tokens[pos++] !== ")") throw new TemplateError("(", "unbalanced parentheses in template");
      return inner;
    }
    if (token.startsWith('"') || token.startsWith("`")) return { kind: "literal", value: unquote(token) };
    if (/^-?\d+(\.\d+)?$/.test(token)) return { kind: "literal", value: Number(token) };
    if (token === ".") return { kind: "dot" };
    if (token.startsWith(".")) {
      const path = token.slice(1).split(".");
      if (!ROOTS.has(path[0]!) || path.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) {
        throw new TemplateError(token, `unsupported template value "${token}"`);
      }
      return { kind: "field", path };
    }
    throw new TemplateError(token, `unsupported template function "${token}"`);
  };
  const command = (terminator?: string): Expr => {
    const head = tokens[pos];
    if (head !== undefined && /^[A-Za-z_][A-Za-z0-9_]*$/.test(head)) {
      if (!FUNCTIONS.has(head)) throw new TemplateError(head, `unsupported template function "${head}"`);
      pos++;
      const args: Expr[] = [];
      while (pos < tokens.length && tokens[pos] !== terminator) args.push(term());
      checkArity(head, args.length);
      return { kind: "call", fn: head, args };
    }
    const value = term();
    if (pos < tokens.length && tokens[pos] !== terminator) {
      throw new TemplateError(tokens[pos]!, `unexpected "${tokens[pos]}" in template expression`);
    }
    return value;
  };
  const expr = command();
  if (pos < tokens.length) throw new TemplateError(tokens[pos]!, `unexpected "${tokens[pos]}" in template`);
  validateLiterals(expr);
  return expr;
}

function checkArity(fn: string, count: number): void {
  const ok =
    fn === "not" ? count === 1 :
    fn === "join" ? count === 2 :
    fn === "re_replace" ? count === 3 :
    count >= 2;
  if (!ok) throw new TemplateError(fn, `template function "${fn}" has the wrong number of arguments`);
}

function validateLiterals(expr: Expr): void {
  if (expr.kind !== "call") return;
  if (expr.fn === "re_replace") {
    const pattern = expr.args[1];
    if (pattern?.kind === "literal" && !definitionRegexValid(String(pattern.value))) {
      throw new TemplateError("re_replace", `re_replace pattern "${String(pattern.value)}" is not a supported regular expression`);
    }
  }
  expr.args.forEach(validateLiterals);
}

/** Parses a template; throws TemplateError naming the first unsupported construct. */
export function parseTemplate(source: string): Node[] {
  const actions = lex(source);
  let index = 0;
  const parseBlock = (stopAt: Set<string>): { nodes: Node[]; stop: string | null } => {
    const nodes: Node[] = [];
    while (index < actions.length) {
      const { text, action } = actions[index]!;
      if (text) nodes.push({ kind: "text", value: text });
      if (action === null) {
        index++;
        continue;
      }
      const keyword = action.split(/\s+/)[0] ?? "";
      if (action.startsWith("/*")) {
        index++;
        continue;
      }
      if (stopAt.has(keyword)) {
        // leave the text consumed, mark the action itself as pending for the caller
        actions[index] = { text: "", action };
        return { nodes, stop: action };
      }
      index++;
      if (keyword === "if") {
        const branches: { cond: Expr; body: Node[] }[] = [];
        let cond = parseExpr(action.slice(2).trim());
        let otherwise: Node[] = [];
        for (;;) {
          const block = parseBlock(new Set(["else", "end"]));
          branches.push({ cond, body: block.nodes });
          if (block.stop === null) throw new TemplateError("if", 'template "if" without matching "end"');
          index++;
          if (block.stop === "end") break;
          const rest = block.stop.slice(4).trim();
          if (rest.startsWith("if ")) {
            cond = parseExpr(rest.slice(3).trim());
            continue;
          }
          if (rest !== "") throw new TemplateError("else", `unsupported template construct "else ${rest}"`);
          const tail = parseBlock(new Set(["end"]));
          if (tail.stop === null) throw new TemplateError("if", 'template "if" without matching "end"');
          index++;
          otherwise = tail.nodes;
          break;
        }
        nodes.push({ kind: "if", branches, otherwise });
        continue;
      }
      if (keyword === "range") {
        const expr = parseExpr(action.slice(5).trim());
        const block = parseBlock(new Set(["else", "end"]));
        if (block.stop === null) throw new TemplateError("range", 'template "range" without matching "end"');
        index++;
        let otherwise: Node[] = [];
        if (block.stop !== "end") {
          if (block.stop.trim() !== "else") throw new TemplateError("else", `unsupported template construct "${block.stop}"`);
          const tail = parseBlock(new Set(["end"]));
          if (tail.stop === null) throw new TemplateError("range", 'template "range" without matching "end"');
          index++;
          otherwise = tail.nodes;
        }
        nodes.push({ kind: "range", expr, body: block.nodes, otherwise });
        continue;
      }
      if (keyword === "else" || keyword === "end") {
        throw new TemplateError(keyword, `unexpected template "{{ ${keyword} }}"`);
      }
      if (["with", "define", "template", "block", "break", "continue"].includes(keyword)) {
        throw new TemplateError(keyword, `unsupported template construct "{{ ${action} }}"`);
      }
      nodes.push({ kind: "output", expr: parseExpr(action) });
    }
    return { nodes, stop: null };
  };
  const { nodes } = parseBlock(new Set());
  return nodes;
}

/** Null when the template is within the supported subset, otherwise the named problem. */
export function templateIssue(source: string): string | null {
  if (!source.includes("{{")) return null;
  try {
    parseTemplate(source);
    return null;
  } catch (error) {
    return error instanceof TemplateError ? error.message : String(error);
  }
}

const QUERY_ALIASES: Record<string, (q: Record<string, unknown>, ctx: TemplateContext) => unknown> = {
  keywords: (_q, ctx) => ctx.keywords,
  q: (q) => q["q"],
  series: (q) => q["q"],
  movie: (q) => q["q"],
  ep: (q) => q["ep"],
  episode: (q) => q["ep"],
  season: (q) => q["season"],
  imdbidshort: (q) => (typeof q["imdbid"] === "string" ? q["imdbid"].replace(/^tt/i, "") : undefined),
  categories: (_q, ctx) => ctx.categories,
};

function resolveField(path: string[], ctx: TemplateContext): TemplateValue {
  const [root, key] = path;
  switch (root) {
    case "Keywords":
      return ctx.keywords;
    case "Categories":
      return ctx.categories;
    case "True":
      return true;
    case "False":
      return false;
    case "Config":
      return key ? (ctx.config[key] ?? "") : "";
    case "Result":
      return key ? (ctx.result?.[key] ?? "") : "";
    case "Today": {
      const today = ctx.today ?? new Date();
      if (key === "Year") return String(today.getUTCFullYear());
      if (key === "Month") return String(today.getUTCMonth() + 1);
      if (key === "Day") return String(today.getUTCDate());
      return today.toISOString().slice(0, 10);
    }
    case "Query": {
      if (!key) return "";
      const lower = key.toLowerCase();
      const value = QUERY_ALIASES[lower]?.(ctx.query, ctx) ?? ctx.query[lower];
      if (Array.isArray(value)) return value.map(String);
      return value == null ? "" : String(value);
    }
    default:
      return "";
  }
}

export function templateString(value: TemplateValue): string {
  if (Array.isArray(value)) return value.join(",");
  return String(value);
}

function truthy(value: TemplateValue): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (Array.isArray(value)) return value.length > 0;
  return value !== "" && value !== "false";
}

function evaluate(expr: Expr, ctx: TemplateContext, dot: TemplateValue): TemplateValue {
  switch (expr.kind) {
    case "literal":
      return expr.value;
    case "dot":
      return dot;
    case "field":
      return resolveField(expr.path, ctx);
    case "call": {
      const args = () => expr.args.map((arg) => evaluate(arg, ctx, dot));
      switch (expr.fn) {
        case "and": {
          let last: TemplateValue = true;
          for (const arg of expr.args) {
            last = evaluate(arg, ctx, dot);
            if (!truthy(last)) return last;
          }
          return last;
        }
        case "or": {
          let last: TemplateValue = false;
          for (const arg of expr.args) {
            last = evaluate(arg, ctx, dot);
            if (truthy(last)) return last;
          }
          return last;
        }
        case "not":
          return !truthy(evaluate(expr.args[0]!, ctx, dot));
        case "eq": {
          const [first, ...rest] = args().map(templateString);
          return rest.some((value) => value === first);
        }
        case "ne": {
          const [a, b] = args().map(templateString);
          return a !== b;
        }
        case "join": {
          const [list, sep] = args();
          return Array.isArray(list) ? list.join(templateString(sep ?? "")) : templateString(list ?? "");
        }
        case "re_replace": {
          const [input, pattern, replacement] = args().map((value) => templateString(value ?? ""));
          return definitionRegexReplace(pattern!, input!, replacement!) ?? input!;
        }
      }
      return "";
    }
  }
}

/** Encodes one inserted value for the place it lands in (a URL path or a raw query string). */
export type TemplateEncoder = (value: string) => string;

/** The operator's own settings (sort order, site link) are parts of the URL, never text to escape. */
function isSetting(expr: Expr): boolean {
  return expr.kind === "field"
    ? expr.path[0] === "Config"
    : expr.kind === "literal" || (expr.kind === "call" && expr.args.every(isSetting));
}

function renderNodes(nodes: Node[], ctx: TemplateContext, dot: TemplateValue, encode?: TemplateEncoder): string {
  let out = "";
  for (const node of nodes) {
    if (node.kind === "text") out += node.value;
    else if (node.kind === "output") {
      const value = templateString(evaluate(node.expr, ctx, dot));
      out += encode && !isSetting(node.expr) ? encode(value) : value;
    }
    else if (node.kind === "if") {
      const branch = node.branches.find((candidate) => truthy(evaluate(candidate.cond, ctx, dot)));
      out += renderNodes(branch ? branch.body : node.otherwise, ctx, dot, encode);
    } else {
      const value = evaluate(node.expr, ctx, dot);
      const items = Array.isArray(value) ? value : value === "" || value === false ? [] : [templateString(value)];
      if (items.length === 0) out += renderNodes(node.otherwise, ctx, dot, encode);
      for (const item of items) out += renderNodes(node.body, ctx, item, encode);
    }
  }
  return out;
}

const parsedCache = new Map<string, Node[]>();

/**
 * Renders a template. Callers validate first; an unsupported construct here throws TemplateError.
 * `encode` is applied to every inserted search value, not to the template's own text or settings.
 */
export function renderTemplate(source: string, ctx: TemplateContext, encode?: TemplateEncoder): string {
  if (!source.includes("{{")) return source;
  let nodes = parsedCache.get(source);
  if (!nodes) {
    nodes = parseTemplate(source);
    if (parsedCache.size > 512) parsedCache.clear();
    parsedCache.set(source, nodes);
  }
  return renderNodes(nodes, ctx, "", encode);
}
