import { nowIso, type Db } from "@mediarr/database";
import { cachedSetting, invalidateCachedSetting } from "./settingCache.js";

export const MFA_POLICY_KEY = "auth.mfaEnforcement";
export const MFA_POLICIES = ["optional", "admins", "all"] as const;
export type MfaPolicy = (typeof MFA_POLICIES)[number];

export function isMfaPolicy(value: string | undefined): value is MfaPolicy {
  return MFA_POLICIES.includes(value as MfaPolicy);
}

export class MfaPolicyService {
  constructor(private readonly db: Db) {}

  async get(): Promise<MfaPolicy> {
    const row = await this.db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", MFA_POLICY_KEY)
      .executeTakeFirst();
    return isMfaPolicy(row?.value) ? row.value : "optional";
  }

  /**
   * D15: the per-request read (auth hook) — cached up to 3 s per process. `set` invalidates it in
   * this process; another process sees a change within the 3 s TTL.
   */
  async getCached(): Promise<MfaPolicy> {
    const value = await cachedSetting(this.db, MFA_POLICY_KEY);
    return isMfaPolicy(value ?? undefined) ? (value as MfaPolicy) : "optional";
  }

  applies(policy: MfaPolicy, role: string): boolean {
    // "admins" covers every privileged role: operators acquire and control jobs too (TODO 322)
    return policy === "all" || (policy === "admins" && (role === "admin" || role === "operator"));
  }

  async usersMissingMfa(
    policy: MfaPolicy
  ): Promise<Array<{ id: string; username: string; role: string }>> {
    if (policy === "optional") return [];
    let query = this.db
      .selectFrom("users")
      .leftJoin("user_mfa", "user_mfa.user_id", "users.id")
      .select(["users.id", "users.username", "users.role"])
      .where("users.disabled_at", "is", null)
      .where("user_mfa.confirmed_at", "is", null);
    if (policy === "admins") query = query.where("users.role", "=", "admin");
    return query.orderBy("users.username").execute();
  }

  async set(policy: MfaPolicy): Promise<void> {
    const now = nowIso();
    const existing = await this.db
      .selectFrom("app_settings")
      .select("key")
      .where("key", "=", MFA_POLICY_KEY)
      .executeTakeFirst();
    if (existing) {
      await this.db
        .updateTable("app_settings")
        .set({ value: policy, updated_at: now })
        .where("key", "=", MFA_POLICY_KEY)
        .execute();
    } else {
      await this.db
        .insertInto("app_settings")
        .values({ key: MFA_POLICY_KEY, value: policy, updated_at: now })
        .execute();
    }
    // `set` runs only on the app Db (autocommit; transactions only `get`): the value is committed
    // here, so invalidating now cannot let another request re-cache the old policy
    invalidateCachedSetting(MFA_POLICY_KEY);
  }
}
