import * as cheerio from "cheerio";
import { z } from "zod";
import { definitionRegexValid } from "./regex.js";
import { templateIssue } from "./template.js";

/**
 * Clean-room, Cardigann-v11-COMPATIBLE definition schema (subset). See ADR 0002: no Prowlarr
 * code or YAML ships with Mediarr; users import definitions themselves. Definitions using
 * features outside this subset fail validation with the unsupported feature NAMED — never
 * silently misbehave.
 */

/** Filters the runtime implements (field filters and search.keywordsfilters). */
export const SUPPORTED_FILTERS = [
  "replace",
  "re_replace",
  "split",
  "trim",
  "tolower",
  "toupper",
  "querystring",
  "regexp",
  "prepend",
  "append",
  "dateparse",
  "timeparse",
  "timeago",
  "reltime",
  "fuzzytime",
  "urldecode",
  "urlencode",
  "htmldecode",
  "htmlencode",
  "diacritics",
  "validate",
  "validfilename",
  "strdump",
] as const;

/** Row filters: "andmatch" keeps the rows whose title holds every searched word. */
export const SUPPORTED_ROW_FILTERS = ["andmatch", "strdump"] as const;

const filterSchema = z.object({
  // any name parses; validateDefinition reports a name outside SUPPORTED_FILTERS as unsupported
  name: z.string().min(1),
  args: z.union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))]).optional(),
});

const fieldSchema = z.object({
  selector: z.string().optional(),
  /** literal value (or template) instead of a selector */
  text: z.union([z.string(), z.number()]).optional(),
  attribute: z.string().optional(),
  /** child elements removed before reading the text */
  remove: z.string().optional(),
  /** selector → value table; "*" is the fallback */
  case: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  /** value (or template) when the selector finds nothing */
  default: z.union([z.string(), z.number()]).optional(),
  filters: z.array(filterSchema).optional(),
  optional: z.boolean().optional(),
});

const settingSchema = z.object({
  name: z.string(),
  // "info_cookie", "info_flaresolverr", … are notes for the operator, exactly like "info"
  type: z.preprocess(
    (value) => (typeof value === "string" && /^info_\w+$/.test(value) ? "info" : value),
    z.enum(["text", "password", "checkbox", "select", "multi-select", "info"])
  ),
  label: z.string().optional(),
  default: z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]).optional(),
  options: z.record(z.string(), z.string()).optional(),
});

const scalar = z.union([z.string(), z.number(), z.boolean()]).transform(String);
const headersSchema = z.record(z.string(), z.union([scalar, z.array(scalar)])).optional();

const categoryMappingSchema = z.object({
  id: z.union([z.string(), z.number()]),
  cat: z.union([z.string(), z.number()]),
  desc: z.string().optional(),
  /** used when a search asks for no category at all */
  default: z.boolean().optional(),
});

const errorSelectors = z.array(z.object({ selector: z.string(), message: fieldSchema.optional() })).optional();

/** `path: x` is the older way to write `paths: [{ path: x }]`. */
function withPaths(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const search = value as Record<string, unknown>;
  return search["paths"] === undefined && typeof search["path"] === "string"
    ? { ...search, paths: [{ path: search["path"] }] }
    : value;
}

const downloadSelectorSchema = fieldSchema.extend({ selector: z.string() });

export const definitionSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/),
  name: z.string(),
  description: z.string().optional(),
  language: z.string().default("en-US"),
  type: z.enum(["public", "semi-private", "private"]),
  /** The Cardigann format describes torrent sites only; a usenet site must say so. */
  protocol: z.enum(["torrent", "usenet"]).default("torrent"),
  encoding: z.string().optional(),
  /** seconds between two requests to the site */
  requestDelay: z.number().min(0).optional(),
  links: z.array(z.string().url()).min(1),
  legacylinks: z.array(z.string()).optional(),
  caps: z
    .object({
      categorymappings: z.array(categoryMappingSchema).default([]),
      /** older shorthand: site id → category name */
      categories: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
      modes: z.record(z.string(), z.array(z.string())),
    })
    .transform(({ categories, ...caps }) => ({
      ...caps,
      categorymappings: [
        ...caps.categorymappings,
        ...Object.entries(categories ?? {}).map(([id, cat]): z.infer<typeof categoryMappingSchema> => ({ id, cat })),
      ],
    })),
  settings: z.array(settingSchema).default([]),
  login: z
    .object({
      /** `token` is Mediarr's own addition: a site API that answers a sign-in with an access token */
      method: z.enum(["post", "cookie", "get", "form", "oneurl", "token"]),
      path: z.string().optional(),
      /** where the form posts to when that is not the form's own action */
      submitpath: z.string().optional(),
      /** selector of the login form (method form) */
      form: z.string().optional(),
      /** input names are selectors on the login page instead of field names */
      selectors: z.boolean().optional(),
      inputs: z.record(z.string(), scalar).optional(),
      /** extra form values, and extra query values, read from the login page */
      selectorinputs: z.record(z.string(), fieldSchema).optional(),
      getselectorinputs: z.record(z.string(), fieldSchema).optional(),
      cookies: z.array(z.string()).optional(),
      /** method token: where the JSON answer holds the token, and the header that carries it */
      token: z.object({
        selector: z.string().min(1),
        header: z.string().regex(/^[A-Za-z0-9-]{1,100}$/).default("authorization"),
        prefix: z.string().default("Bearer "),
      }).optional(),
      headers: headersSchema,
      error: errorSelectors,
      test: z.object({ path: z.string(), selector: z.string().optional() }).optional(),
    })
    .optional(),
  download: z
    .object({
      /** tried in order on the release's page; the first that yields a working link wins */
      selectors: z.array(downloadSelectorSchema).optional(),
      infohash: z.object({ hash: downloadSelectorSchema, title: downloadSelectorSchema.optional() }).optional(),
      headers: headersSchema,
    })
    .nullish(),
  search: z.preprocess(withPaths, z.object({
    paths: z
      .array(
        z.object({
          path: z.string(),
          /** "get", "post", or a template that yields one of them */
          method: z.string().default("get"),
          response: z
            .object({
              type: z.enum(["json", "xml", "html"]).default("html"),
              noResultsMessage: z.string().optional(),
            })
            .optional(),
          categories: z.array(z.union([z.string(), z.number()])).optional(),
          inputs: z.record(z.string(), scalar).optional(),
          inheritinputs: z.boolean().default(true),
        })
      )
      .min(1),
    inputs: z.record(z.string(), scalar).default({}),
    /** HTTP statuses with which the site says "nothing found" (Mediarr's own addition) */
    emptystatus: z.array(z.number().int().min(400).max(499)).optional(),
    /** also send the inputs that are empty */
    allowEmptyInputs: z.boolean().default(false),
    headers: headersSchema,
    keywordsfilters: z.array(filterSchema).optional(),
    error: errorSelectors,
    rows: z.object({
      selector: z.string(),
      attribute: z.string().optional(),
      remove: z.string().optional(),
      /** each result continues in this many following rows */
      after: z.number().int().min(0).max(20).optional(),
      filters: z.array(filterSchema).optional(),
      /** number of results a JSON answer reports; 0 means none, whatever the rows hold */
      count: z.object({ selector: z.string() }).optional(),
    }),
    fields: z.record(z.string(), fieldSchema),
  })),
});

export type IndexerDefinition = z.infer<typeof definitionSchema>;
export type DefinitionField = z.infer<typeof fieldSchema>;
export type DefinitionFilter = z.infer<typeof filterSchema>;

export type DefinitionCompatibilityStatus = "ready" | "unsupported" | "invalid";

export interface DefinitionValidation {
  valid: boolean;
  /** every problem, schema errors and unsupported features alike */
  errors: string[];
  /** the unsupported Cardigann features, each named (subset of errors) */
  unsupported: string[];
  /** ready = runs; unsupported = well-formed but uses a feature the runtime lacks; invalid = schema errors */
  status: DefinitionCompatibilityStatus;
  definition: IndexerDefinition | null;
}

/** The standard Newznab/Torznab categories by name; numeric ids pass through. */
export const CATEGORY_NAME_MAP: Record<string, number> = {
  "Console": 1000, "Console/NDS": 1010, "Console/PSP": 1020, "Console/Wii": 1030, "Console/XBox": 1040,
  "Console/XBox 360": 1050, "Console/Wiiware": 1060, "Console/XBox 360 DLC": 1070, "Console/PS3": 1080,
  "Console/Other": 1090, "Console/3DS": 1110, "Console/PS Vita": 1120, "Console/WiiU": 1130,
  "Console/XBox One": 1140, "Console/PS4": 1180,
  "Movies": 2000, "Movies/Foreign": 2010, "Movies/Other": 2020, "Movies/SD": 2030, "Movies/HD": 2040,
  "Movies/UHD": 2045, "Movies/BluRay": 2050, "Movies/3D": 2060, "Movies/DVD": 2070, "Movies/WEB-DL": 2080,
  "Movies/x265": 2090,
  "Audio": 3000, "Audio/MP3": 3010, "Audio/Video": 3020, "Audio/Audiobook": 3030, "Audio/Lossless": 3040,
  "Audio/Other": 3050, "Audio/Foreign": 3060,
  "PC": 4000, "PC/0day": 4010, "PC/ISO": 4020, "PC/Mac": 4030, "PC/Mobile-Other": 4040, "PC/Games": 4050,
  "PC/Mobile-iOS": 4060, "PC/Mobile-Android": 4070,
  "TV": 5000, "TV/WEB-DL": 5010, "TV/Foreign": 5020, "TV/SD": 5030, "TV/HD": 5040, "TV/UHD": 5045,
  "TV/Other": 5050, "TV/Sport": 5060, "TV/Anime": 5070, "TV/Documentary": 5080, "TV/x265": 5090,
  "XXX": 6000, "XXX/DVD": 6010, "XXX/WMV": 6020, "XXX/XviD": 6030, "XXX/x264": 6040, "XXX/UHD": 6045,
  "XXX/Pack": 6050, "XXX/ImageSet": 6060, "XXX/Other": 6070, "XXX/SD": 6080, "XXX/WEB-DL": 6090,
  "Books": 7000, "Books/Mags": 7010, "Books/EBook": 7020, "Books/Comics": 7030, "Books/Technical": 7040,
  "Books/Other": 7050, "Books/Foreign": 7060,
  "Other": 8000, "Other/Misc": 8010, "Other/Hashed": 8020,
};

export function mapCategory(cat: string | number): number | null {
  if (typeof cat === "number") return cat;
  const parsed = Number(cat);
  if (Number.isFinite(parsed)) return parsed;
  return CATEGORY_NAME_MAP[cat] ?? null;
}

/**
 * Cardigann keys the clean-room runtime does not implement. Zod would otherwise strip them, so a
 * definition depending on them would run but silently misbehave: they are named instead.
 */
const UNSUPPORTED_KEYS: { path: string[]; feature: string }[] = [
  { path: ["login", "captcha"], feature: "login.captcha (captcha login)" },
  { path: ["search", "preprocessingfilters"], feature: "search.preprocessingfilters" },
  { path: ["search", "rows", "dateheaders"], feature: "search.rows.dateheaders" },
  { path: ["search", "rows", "multiple"], feature: "search.rows.multiple (nested JSON rows)" },
  { path: ["search", "rows", "attribute"], feature: "search.rows.attribute (nested JSON rows)" },
  { path: ["download", "before"], feature: "download.before (request before download)" },
];

function rawAt(value: unknown, path: string[]): unknown {
  let current = value;
  for (const key of path) {
    if (current == null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function rawFeatureIssues(raw: unknown): string[] {
  const issues: string[] = [];
  for (const { path, feature } of UNSUPPORTED_KEYS) {
    const value = rawAt(raw, path);
    if (value !== undefined && value !== null && value !== false) {
      issues.push(`${path.join(".")}: unsupported feature ${feature}`);
    }
  }
  const responseType = rawAt(raw, ["download", "method"]);
  if (responseType === "post") issues.push("download.method: unsupported feature download.method post");
  return issues;
}

const EMPTY_PAGE = cheerio.load("<p></p>");

/** Validates YAML text against the schema AND the supported template/filter/feature subset. */
export function validateDefinition(parsedYaml: unknown): DefinitionValidation {
  const unsupported = rawFeatureIssues(parsedYaml);
  const result = definitionSchema.safeParse(parsedYaml);
  if (!result.success) {
    const errors = result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    return { valid: false, errors: [...errors, ...unsupported], unsupported, status: "invalid", definition: null };
  }
  const definition = result.data;
  const errors: string[] = [];

  const checkTemplate = (value: string | number | undefined, where: string): void => {
    if (typeof value !== "string") return;
    const issue = templateIssue(value);
    if (issue) unsupported.push(`${where}: unsupported template construct (${issue})`);
  };
  const checkFilters = (filters: DefinitionFilter[] | undefined, where: string): void => {
    for (const [index, filter] of (filters ?? []).entries()) {
      if (!(SUPPORTED_FILTERS as readonly string[]).includes(filter.name)) {
        unsupported.push(`${where}[${index}]: unsupported filter "${filter.name}"`);
        continue;
      }
      const args = Array.isArray(filter.args) ? filter.args : filter.args == null ? [] : [filter.args];
      for (const arg of args) checkTemplate(arg, `${where}[${index}].args`);
      if ((filter.name === "regexp" || filter.name === "re_replace") && typeof args[0] === "string" && !args[0].includes("{{")) {
        if (!definitionRegexValid(args[0])) {
          unsupported.push(`${where}[${index}]: ${filter.name} pattern "${args[0]}" is not a supported regular expression`);
        }
      }
    }
  };
  const checkSelector = (selector: string | undefined, where: string): void => {
    if (selector === undefined) return;
    if (selector.includes("{{")) return checkTemplate(selector, where);
    const css = selector.replace(/^:root\s*/, "");
    if (css === "") return;
    try {
      EMPTY_PAGE(css);
    } catch (error) {
      unsupported.push(`${where}: unsupported selector "${selector}" (${error instanceof Error ? error.message : "invalid"})`);
    }
  };
  const checkField = (field: DefinitionField, where: string, html = true): void => {
    if (html) {
      checkSelector(field.selector, `${where}.selector`);
      checkSelector(field.remove, `${where}.remove`);
      if (field.selector) {
        for (const key of Object.keys(field.case ?? {})) if (key !== "*") checkSelector(key, `${where}.case`);
      }
    }
    checkTemplate(field.text, `${where}.text`);
    checkTemplate(field.default, `${where}.default`);
    checkFilters(field.filters, `${where}.filters`);
  };
  const checkErrors = (list: { selector: string; message?: DefinitionField | undefined }[] | undefined, where: string): void => {
    for (const [index, error] of (list ?? []).entries()) {
      checkSelector(error.selector, `${where}[${index}].selector`);
      if (error.message) checkField(error.message, `${where}[${index}].message`);
    }
  };
  const checkHeaders = (headers: Record<string, string | string[]> | undefined, where: string): void => {
    for (const [key, value] of Object.entries(headers ?? {})) {
      for (const item of [value].flat()) checkTemplate(item, `${where}.${key}`);
    }
  };
  // JSON and XML answers are read by path, so their selectors are not CSS
  const html = definition.search.paths.some((path) => (path.response?.type ?? "html") === "html");

  for (const [key, value] of Object.entries(definition.search.inputs)) checkTemplate(value, `search.inputs.${key}`);
  checkHeaders(definition.search.headers, "search.headers");
  for (const [index, path] of definition.search.paths.entries()) {
    checkTemplate(path.path, "search.paths.path");
    if (path.method.includes("{{")) checkTemplate(path.method, `search.paths[${index}].method`);
    else if (!/^(get|post)$/i.test(path.method)) errors.push(`search.paths[${index}].method: expected get or post`);
    for (const [key, value] of Object.entries(path.inputs ?? {})) {
      checkTemplate(value, `search.paths[${index}].inputs.${key}`);
    }
  }
  checkFilters(definition.search.keywordsfilters, "search.keywordsfilters");
  for (const filter of definition.search.rows.filters ?? []) {
    if (!(SUPPORTED_ROW_FILTERS as readonly string[]).includes(filter.name)) {
      unsupported.push(`search.rows.filters: unsupported row filter "${filter.name}"`);
    }
  }
  if (html) {
    checkSelector(definition.search.rows.selector, "search.rows.selector");
    checkSelector(definition.search.rows.remove, "search.rows.remove");
  } else checkTemplate(definition.search.rows.selector, "search.rows.selector");
  for (const [name, field] of Object.entries(definition.search.fields)) checkField(field, `search.fields.${name}`, html);
  checkErrors(definition.search.error, "search.error");
  for (const [index, selector] of (definition.download?.selectors ?? []).entries()) {
    checkField(selector, `download.selectors[${index}]`);
  }
  if (definition.download?.infohash) {
    checkField(definition.download.infohash.hash, "download.infohash.hash");
    if (definition.download.infohash.title) checkField(definition.download.infohash.title, "download.infohash.title");
  }
  checkHeaders(definition.download?.headers, "download.headers");
  if (definition.login) {
    if ((definition.login.method === "token") !== (definition.login.token !== undefined))
      errors.push("login.token belongs to login.method token, and only there");
    checkTemplate(definition.login.path, "login.path");
    for (const [key, value] of Object.entries(definition.login.inputs ?? {})) checkTemplate(value, `login.inputs.${key}`);
    checkHeaders(definition.login.headers, "login.headers");
    checkTemplate(definition.login.submitpath, "login.submitpath");
    checkSelector(definition.login.form, "login.form");
    checkErrors(definition.login.error, "login.error");
    checkSelector(definition.login.test?.selector, "login.test.selector");
    for (const [key, field] of Object.entries(definition.login.selectorinputs ?? {})) checkField(field, `login.selectorinputs.${key}`);
    for (const [key, field] of Object.entries(definition.login.getselectorinputs ?? {})) checkField(field, `login.getselectorinputs.${key}`);
  }

  for (const mapping of definition.caps.categorymappings) {
    if (mapCategory(mapping.cat) === null) {
      errors.push(`caps.categorymappings: unknown category name "${mapping.cat}"`);
    }
  }

  const all = [...errors, ...unsupported];
  const status: DefinitionCompatibilityStatus =
    errors.length > 0 ? "invalid" : unsupported.length > 0 ? "unsupported" : "ready";
  return { valid: all.length === 0, errors: all, unsupported, status, definition: all.length === 0 ? definition : null };
}

/** Compatibility of stored YAML text: re-validates so the status reflects the current runtime. */
export function definitionCompatibility(yamlText: string, parse: (text: string) => unknown): DefinitionValidation {
  try {
    return validateDefinition(parse(yamlText));
  } catch (error) {
    return {
      valid: false,
      errors: [`YAML parse error: ${(error as Error).message}`],
      unsupported: [],
      status: "invalid",
      definition: null,
    };
  }
}
