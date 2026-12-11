import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { nowIso, type Db } from "@mediarr/database";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { WAVE1_ROUTE_AUTHORIZATION, authorizeAction, requireAdmin } from "../plugins/auth.js";
import type { Runtime } from "../services/runtime.js";

/**
 * SN004: the Start layout (block order + hidden blocks) per account, so every device shows the
 * same Start. Reading is open to every signed-in role for their own account only. Saving is an
 * ordinary mutation: it has NO deny-all exemption, so under Observe/Shadow the central effect guard
 * refuses it and the web keeps its browser copy (and says so). Block ids are validated in shape
 * only; the web normalizes unknown or new blocks.
 */
export const HOME_LAYOUT_KEY = "home.layout";

const blockId = z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,39}$/);
export const homeLayoutSchema = z
  .object({
    order: z.array(blockId).max(32),
    hidden: z.array(blockId).max(32),
    // SN005: an own order and visibility for phone-sized screens; absent = follow the desktop layout
    phone: z
      .object({ order: z.array(blockId).max(32), hidden: z.array(blockId).max(32) })
      .strict()
      .optional(),
  })
  .strict();
export type StoredHomeLayout = z.infer<typeof homeLayoutSchema>;

export async function readHomeLayout(
  db: Db,
  userId: string
): Promise<{ layout: StoredHomeLayout | null; updatedAt: string | null }> {
  const row = await db
    .selectFrom("user_preferences")
    .select(["value", "updated_at"])
    .where("user_id", "=", userId)
    .where("key", "=", HOME_LAYOUT_KEY)
    .executeTakeFirst();
  if (!row) return { layout: null, updatedAt: null };
  try {
    const parsed = homeLayoutSchema.safeParse(JSON.parse(row.value));
    // a damaged stored value reads as "no server layout": the browser copy keeps working
    return parsed.success ? { layout: parsed.data, updatedAt: row.updated_at } : { layout: null, updatedAt: null };
  } catch {
    return { layout: null, updatedAt: null };
  }
}

/**
 * SN097: which media types an account sees in menu, search and Start. Chosen per account by an
 * administrator, separate from the Adult permission. It is a PRESENTATION choice: it hides
 * navigation and Start blocks, it does not restrict what the account may read through the API.
 * `null` = every media type (the default).
 */
export const MEDIA_TYPES_KEY = "media.types";
export const ACCOUNT_MEDIA_TYPES = [
  "movies",
  "series",
  "music",
  "games",
  "books",
  "audiobooks",
  "comics",
  "podcasts",
  "periodicals",
  "creators",
] as const;
const mediaTypesSchema = z
  .object({ mediaTypes: z.array(z.enum(ACCOUNT_MEDIA_TYPES)).min(1).max(ACCOUNT_MEDIA_TYPES.length).nullable() })
  .strict();

export async function readMediaTypes(db: Db, userId: string): Promise<string[] | null> {
  const row = await db
    .selectFrom("user_preferences")
    .select(["value"])
    .where("user_id", "=", userId)
    .where("key", "=", MEDIA_TYPES_KEY)
    .executeTakeFirst();
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.value) as unknown;
    if (!Array.isArray(parsed)) return null;
    const known = parsed.filter((value): value is string => (ACCOUNT_MEDIA_TYPES as readonly string[]).includes(value as string));
    return known.length > 0 ? [...new Set(known)] : null;
  } catch {
    return null;
  }
}

/**
 * SN025/SN033/SN059/SN075: small per-account shell choices — own shortcut keys (`"g m"` → `"g f"`),
 * the order of the media types in the Library menu group, and which tour and "what is new" card
 * were seen. Presentation only, validated in shape; the web ignores what it does not know. Saving
 * is an ordinary mutation without a deny-all exemption: under Observe the browser copy stays.
 */
export const SHELL_PREFERENCES_KEY = "shell.prefs";
const shortcutKeys = z.string().regex(/^[a-z0-9?/](?: [a-z0-9])?$/);
export const shellPreferencesSchema = z
  .object({
    shortcuts: z
      .record(shortcutKeys, shortcutKeys)
      .refine((value) => Object.keys(value).length <= 40, "too many shortcuts")
      .optional(),
    navOrder: z.array(z.string().regex(/^\/[a-z0-9-][a-z0-9/-]{0,37}$/)).max(20).optional(),
    tourDone: z.boolean().optional(),
    whatsNewSeen: z.string().regex(/^[A-Za-z0-9._-]{1,40}$/).optional(),
  })
  .strict();
export type ShellPreferences = z.infer<typeof shellPreferencesSchema>;

export async function readShellPreferences(db: Db, userId: string): Promise<ShellPreferences | null> {
  const row = await db
    .selectFrom("user_preferences")
    .select(["value"])
    .where("user_id", "=", userId)
    .where("key", "=", SHELL_PREFERENCES_KEY)
    .executeTakeFirst();
  if (!row) return null;
  try {
    const parsed = shellPreferencesSchema.safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * SN092: the quiet-hours windows of the enabled notification rules on enabled targets, with how
 * many enabled rules there are, so the top bar can tell "quiet" from "partly quiet". Read-only.
 */
export async function readQuietHours(db: Db): Promise<{ rules: number; windows: { window: string; bypassCritical: boolean }[] }> {
  const rows = await db
    .selectFrom("notification_rules")
    .innerJoin("notification_targets", "notification_targets.id", "notification_rules.target_id")
    .select(["notification_rules.quiet_hours as quiet_hours", "notification_rules.quiet_hours_bypass_critical as bypass"])
    .where("notification_rules.enabled", "=", 1)
    .where("notification_targets.enabled", "=", 1)
    .limit(200)
    .execute();
  return {
    rules: rows.length,
    windows: rows
      .filter((row) => typeof row.quiet_hours === "string" && row.quiet_hours.length > 0 && row.quiet_hours.length <= 40)
      .slice(0, 50)
      .map((row) => ({ window: row.quiet_hours!, bypassCritical: Number(row.bypass) === 1 })),
  };
}

/** SN075: an account created within the last seven days counts as new (the tour may be offered). */
export const NEW_ACCOUNT_DAYS = 7;
export async function isNewAccount(db: Db, userId: string, now: number = Date.now()): Promise<boolean> {
  const row = await db.selectFrom("users").select("created_at").where("id", "=", userId).executeTakeFirst();
  const created = row ? Date.parse(row.created_at) : Number.NaN;
  return Number.isFinite(created) && now - created >= 0 && now - created < NEW_ACCOUNT_DAYS * 86_400_000;
}

/**
 * ST103: interface language and density per account, so they follow the person to another device.
 * Presentation only. Saving is an ordinary mutation without a deny-all exemption: under Observe the
 * browser keeps its own choice and retries later.
 */
export const DISPLAY_PREFS_KEY = "display.prefs";
export const displayPrefsSchema = z
  .object({
    locale: z.enum(["en", "nl"]).optional(),
    density: z.enum(["comfortable", "compact", "dense"]).optional(),
  })
  .strict();
export type DisplayPrefs = z.infer<typeof displayPrefsSchema>;

export async function readDisplayPrefs(db: Db, userId: string): Promise<DisplayPrefs | null> {
  const row = await db
    .selectFrom("user_preferences")
    .select(["value"])
    .where("user_id", "=", userId)
    .where("key", "=", DISPLAY_PREFS_KEY)
    .executeTakeFirst();
  if (!row) return null;
  try {
    const parsed = displayPrefsSchema.safeParse(JSON.parse(row.value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function registerAccountPreferenceRoutes(app: FastifyInstance, db: Db, runtime: Pick<Runtime, "authorizeDatabaseMutation">): void {
  app.get("/account/home-layout", { schema: { tags: ["account"] } }, async (req) => {
    const user = authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.read);
    return readHomeLayout(db, user.id);
  });

  app.put(
    "/admin/users/:id/media-types",
    {
      schema: { params: z.object({ id: z.string().min(1).max(64) }), body: mediaTypesSchema, tags: ["account"] },
      bodyLimit: 4 * 1024,
    },
    async (req) => {
      requireAdmin(req);
      if (!(await runtime.authorizeDatabaseMutation(db, "account.media-types")))
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.runtime_is_in_deny_all_264f3c2bde"),
          503
        );
      const { id } = req.params as { id: string };
      const target = await db.selectFrom("users").select(["id"]).where("id", "=", id).executeTakeFirst();
      if (!target)
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.user_not_found_036932891f"), 404);
      const { mediaTypes } = req.body as z.infer<typeof mediaTypesSchema>;
      const all = mediaTypes === null || ACCOUNT_MEDIA_TYPES.every((type) => mediaTypes.includes(type));
      if (all) {
        await db.deleteFrom("user_preferences").where("user_id", "=", id).where("key", "=", MEDIA_TYPES_KEY).execute();
        return { mediaTypes: null };
      }
      const value = JSON.stringify([...new Set(mediaTypes)]);
      const updatedAt = nowIso();
      await db
        .insertInto("user_preferences")
        .values({ user_id: id, key: MEDIA_TYPES_KEY, value, updated_at: updatedAt })
        .onConflict((conflict) => conflict.columns(["user_id", "key"]).doUpdateSet({ value, updated_at: updatedAt }))
        .execute();
      return { mediaTypes: JSON.parse(value) as string[] };
    }
  );

  app.put(
    "/account/shell-preferences",
    { schema: { body: shellPreferencesSchema, tags: ["account"] }, bodyLimit: 8 * 1024 },
    async (req) => {
      const user = authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.read);
      if (!(await runtime.authorizeDatabaseMutation(db, "account.shell-preferences")))
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.runtime_is_in_deny_all_264f3c2bde"),
          503
        );
      const prefs = req.body as ShellPreferences;
      const value = JSON.stringify({
        ...(prefs.shortcuts ? { shortcuts: prefs.shortcuts } : {}),
        ...(prefs.navOrder ? { navOrder: [...new Set(prefs.navOrder)] } : {}),
        ...(prefs.tourDone !== undefined ? { tourDone: prefs.tourDone } : {}),
        ...(prefs.whatsNewSeen ? { whatsNewSeen: prefs.whatsNewSeen } : {}),
      });
      const updatedAt = nowIso();
      await db
        .insertInto("user_preferences")
        .values({ user_id: user.id, key: SHELL_PREFERENCES_KEY, value, updated_at: updatedAt })
        .onConflict((conflict) => conflict.columns(["user_id", "key"]).doUpdateSet({ value, updated_at: updatedAt }))
        .execute();
      return { shell: JSON.parse(value) as ShellPreferences, updatedAt };
    }
  );

  app.put(
    "/account/display-preferences",
    { schema: { body: displayPrefsSchema, tags: ["account"] }, bodyLimit: 1024 },
    async (req) => {
      const user = authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.read);
      if (!(await runtime.authorizeDatabaseMutation(db, "account.display-preferences")))
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.runtime_is_in_deny_all_264f3c2bde"),
          503
        );
      const patch = req.body as DisplayPrefs;
      const merged = { ...((await readDisplayPrefs(db, user.id)) ?? {}), ...patch };
      const value = JSON.stringify(merged);
      const updatedAt = nowIso();
      await db
        .insertInto("user_preferences")
        .values({ user_id: user.id, key: DISPLAY_PREFS_KEY, value, updated_at: updatedAt })
        .onConflict((conflict) => conflict.columns(["user_id", "key"]).doUpdateSet({ value, updated_at: updatedAt }))
        .execute();
      return { display: merged };
    }
  );

  app.put(
    "/account/home-layout",
    { schema: { body: homeLayoutSchema, tags: ["account"] }, bodyLimit: 8 * 1024 },
    async (req) => {
      const user = authorizeAction(req, WAVE1_ROUTE_AUTHORIZATION.interactiveSearch.read);
      if (!(await runtime.authorizeDatabaseMutation(db, "account.home-layout")))
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.runtime_is_in_deny_all_264f3c2bde"),
          503
        );
      const layout = req.body as StoredHomeLayout;
      const value = JSON.stringify({
        order: [...new Set(layout.order)],
        hidden: [...new Set(layout.hidden)],
        ...(layout.phone ? { phone: { order: [...new Set(layout.phone.order)], hidden: [...new Set(layout.phone.hidden)] } } : {}),
      });
      const updatedAt = nowIso();
      await db
        .insertInto("user_preferences")
        .values({ user_id: user.id, key: HOME_LAYOUT_KEY, value, updated_at: updatedAt })
        .onConflict((conflict) => conflict.columns(["user_id", "key"]).doUpdateSet({ value, updated_at: updatedAt }))
        .execute();
      return { layout: JSON.parse(value) as StoredHomeLayout, updatedAt };
    }
  );
}
