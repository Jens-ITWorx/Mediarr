import { z } from "zod";

/**
 * Clean-room, Cardigann-v11-COMPATIBLE definition schema (subset). See ADR 0002: no Prowlarr
 * code or YAML ships with Mediarr; users import definitions themselves. Definitions using
 * features outside this subset fail validation with the unsupported feature NAMED — never
 * silently misbehave.
 */

const filterSchema = z.object({
  name: z.enum([
    "replace",
    "split",
    "trim",
    "tolower",
    "toupper",
    "querystring",
    "regexp",
    "prepend",
    "append",
    "dateparse",
  ]),
  args: z.union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))]).optional(),
});

const fieldSchema = z.object({
  selector: z.string().optional(),
  /** literal value instead of a selector */
  text: z.union([z.string(), z.number()]).optional(),
  attribute: z.string().optional(),
  filters: z.array(filterSchema).optional(),
  optional: z.boolean().optional(),
});

const settingSchema = z.object({
  name: z.string(),
  type: z.enum(["text", "password", "checkbox", "select", "info"]),
  label: z.string().optional(),
  default: z.union([z.string(), z.number(), z.boolean()]).optional(),
  options: z.record(z.string(), z.string()).optional(),
});

export const definitionSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  description: z.string().optional(),
  language: z.string().default("en-US"),
  type: z.enum(["public", "semi-private", "private"]),
  /** Explicit optional transport declaration; imported definitions without it stay unknown. */
  protocol: z.enum(["torrent", "usenet"]).optional(),
  encoding: z.string().optional(),
  links: z.array(z.string().url()).min(1),
  legacylinks: z.array(z.string()).optional(),
  caps: z.object({
    categorymappings: z
      .array(
        z.object({
          id: z.union([z.string(), z.number()]),
          cat: z.union([z.string(), z.number()]),
          desc: z.string().optional(),
        })
      )
      .default([]),
    modes: z.record(z.string(), z.array(z.string())),
  }),
  settings: z.array(settingSchema).default([]),
  login: z
    .object({
      method: z.enum(["post", "cookie", "get"]),
      path: z.string().optional(),
      inputs: z.record(z.string(), z.string()).optional(),
      error: z.array(z.object({ selector: z.string(), message: fieldSchema.optional() })).optional(),
      test: z.object({ path: z.string(), selector: z.string().optional() }).optional(),
    })
    .optional(),
  search: z.object({
    paths: z
      .array(
        z.object({
          path: z.string(),
          method: z.enum(["get", "post"]).default("get"),
          response: z.object({ type: z.enum(["json", "xml", "html"]).default("html") }).optional(),
          categories: z.array(z.union([z.string(), z.number()])).optional(),
        })
      )
      .min(1),
    inputs: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
    rows: z.object({
      selector: z.string(),
      attribute: z.string().optional(),
    }),
    fields: z.record(z.string(), fieldSchema),
  }),
});

export type IndexerDefinition = z.infer<typeof definitionSchema>;
export type DefinitionField = z.infer<typeof fieldSchema>;
export type DefinitionFilter = z.infer<typeof filterSchema>;

export interface DefinitionValidation {
  valid: boolean;
  errors: string[];
  definition: IndexerDefinition | null;
}

/** Torznab category name → numeric id (common subset; numeric ids pass through). */
export const CATEGORY_NAME_MAP: Record<string, number> = {
  "Movies": 2000,
  "Movies/SD": 2030,
  "Movies/HD": 2040,
  "Movies/UHD": 2045,
  "Movies/BluRay": 2050,
  "Movies/3D": 2060,
  "TV": 5000,
  "TV/SD": 5030,
  "TV/HD": 5040,
  "TV/UHD": 5045,
  "TV/Anime": 5070,
  "TV/Documentary": 5080,
  "Audio": 3000,
  "Audio/MP3": 3010,
  "Audio/Lossless": 3040,
  "Audio/Audiobook": 3030,
  "Books": 7000,
  "Books/EBook": 7020,
  "Books/Comics": 7030,
  "Books/Mags": 7010,
  "PC/Games": 4050,
  "Console": 1000,
  "XXX": 6000,
  "Other": 8000,
};

export function mapCategory(cat: string | number): number | null {
  if (typeof cat === "number") return cat;
  const parsed = Number(cat);
  if (Number.isFinite(parsed)) return parsed;
  return CATEGORY_NAME_MAP[cat] ?? null;
}

const SUPPORTED_TEMPLATE = /\{\{\s*\.(Keywords|Query\.[A-Za-z]+|Config\.[A-Za-z0-9_]+|Categories)\s*\}\}/g;

/** Validates YAML text against the schema AND the supported template/feature subset. */
export function validateDefinition(parsedYaml: unknown): DefinitionValidation {
  const result = definitionSchema.safeParse(parsedYaml);
  if (!result.success) {
    return {
      valid: false,
      errors: result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
      definition: null,
    };
  }
  const definition = result.data;
  const errors: string[] = [];
  if (definition.login?.method === "get") errors.push("login.method: only cookie and post are supported");
  if (definition.search.paths.length > 1) errors.push("search.paths: exactly one search path is supported");

  // template subset check on every input value
  const checkTemplates = (value: string, where: string): void => {
    const leftovers = value.replace(SUPPORTED_TEMPLATE, "").match(/\{\{[^}]*\}\}/);
    if (leftovers) {
      errors.push(`${where}: unsupported template construct "${leftovers[0]}" (supported: .Keywords, .Query.*, .Config.*, .Categories)`);
    }
  };
  for (const [key, value] of Object.entries(definition.search.inputs)) {
    if (typeof value === "string") checkTemplates(value, `search.inputs.${key}`);
  }
  for (const path of definition.search.paths) {
    checkTemplates(path.path, "search.paths.path");
  }
  if (definition.login && definition.login.method === "post") {
    for (const [key, value] of Object.entries(definition.login.inputs ?? {})) {
      checkTemplates(value, `login.inputs.${key}`);
    }
  }

  for (const mapping of definition.caps.categorymappings) {
    if (mapCategory(mapping.cat) === null) {
      errors.push(`caps.categorymappings: unknown category name "${mapping.cat}"`);
    }
  }

  return { valid: errors.length === 0, errors, definition: errors.length === 0 ? definition : null };
}
