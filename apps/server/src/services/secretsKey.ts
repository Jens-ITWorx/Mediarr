import { randomUUID } from "node:crypto";
import type { Db, SecretRotationState } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import type { SecretBox } from "@mediarr/config";

/**
 * Encryption-key lifecycle (H-secret). Binds the encrypted state to a specific key IDENTITY, validates
 * it at startup, and supports controlled rotation — so a restore with the wrong/missing key FAILS
 * CLOSED (SECRETS_LOCKED) instead of coming up "healthy" with undecryptable credentials, and a new key
 * is never silently generated over an existing encrypted database.
 */
const FINGERPRINT_KEY = "secrets.keyFingerprint";

/** Every store that holds an encrypted secret. "blob" = the whole column; "json" = secret fields inside. */
const SECRET_STORES: { table: string; idCol: string; keys?: string[]; cols: { name: string; kind: "blob" | "json" }[] }[] = [
  // FE084: connection restore snapshots contain plaintext secrets only inside this outer envelope.
  // Ordinary custom-format history is plaintext and is skipped by the envelope visitor.
  { table: "config_docs", idCol: "id", cols: [{ name: "content", kind: "blob" }] },
  { table: "app_settings", idCol: "key", keys: ["backup.offsite.settings", "operations.completionWebhook"], cols: [{ name: "value", kind: "json" }] },
  { table: "metadata_provider_credentials", idCol: "provider", cols: [{ name: "secrets", kind: "blob" }] },
  { table: "integrations", idCol: "id", cols: [{ name: "settings", kind: "json" }] },
  { table: "notification_targets", idCol: "id", cols: [{ name: "settings", kind: "json" }] },
  { table: "telegram_admin_links", idCol: "target_id", cols: [{ name: "webhook_secret", kind: "blob" }] },
  { table: "web_push_vapid", idCol: "id", cols: [{ name: "private_key", kind: "blob" }] },
  // apiKey, proxySecret, cookie and cookieUpdatedAt are sealed fields inside the provider settings
  { table: "subtitle_providers", idCol: "id", cols: [{ name: "settings", kind: "json" }] },
  { table: "web_push_subscriptions", idCol: "id", cols: [{ name: "endpoint", kind: "blob" }, { name: "keys", kind: "blob" }] },
  { table: "indexers", idCol: "id", cols: [{ name: "api_key", kind: "blob" }, { name: "settings", kind: "json" }] },
  { table: "download_clients", idCol: "id", cols: [{ name: "password", kind: "blob" }, { name: "api_key", kind: "blob" }, { name: "settings", kind: "json" }] },
  // Kept source links (0326): the sealed donor API key the scheduled source sync opens.
  { table: "source_links", idCol: "id", cols: [{ name: "api_key", kind: "blob" }] },
];

const isEnvelope = (v: unknown): v is string => typeof v === "string" && v.startsWith("enc:v1:");

export type SecretsKeyStatus =
  | { state: "ok"; reason: string; fingerprint: string | null }
  | { state: "fresh"; reason: string; fingerprint: string }
  | { state: "key_mismatch"; reason: string; expected: string | null; actual: string };

export class SecretsKeyService {
  constructor(private readonly db: Db, private readonly box: SecretBox) {}

  async #storedFingerprint(): Promise<string | null> {
    const row = await this.db.selectFrom("app_settings").select("value").where("key", "=", FINGERPRINT_KEY).executeTakeFirst();
    return row?.value ?? null;
  }

  async #setFingerprint(fp: string): Promise<void> {
    const now = nowIso();
    const exists = await this.db.selectFrom("app_settings").select("key").where("key", "=", FINGERPRINT_KEY).executeTakeFirst();
    if (exists) await this.db.updateTable("app_settings").set({ value: fp, updated_at: now }).where("key", "=", FINGERPRINT_KEY).execute();
    else await this.db.insertInto("app_settings").values({ key: FINGERPRINT_KEY, value: fp, updated_at: now }).execute();
  }

  /**
   * Visit EVERY encrypted value across EVERY store (blob columns + secret fields inside JSON columns).
   * The visitor returns true to STOP early. Returns true if it stopped early, false if exhausted. This
   * is the basis of full-coverage validation and rotation verification (V4-S1) — never a single sample.
   */
  async #eachEncryptedValue(visit: (value: string) => boolean): Promise<boolean> {
    for (const store of SECRET_STORES) {
      let query = this.db.selectFrom(store.table as never).selectAll();
      if (store.keys) query = query.where(store.idCol as never, "in", store.keys as never);
      if (store.table === "config_docs") query = query.where("kind" as never, "=", "configuration-restore-point-sealed" as never);
      const rows = await query.execute();
      for (const row of rows as Record<string, unknown>[]) {
        for (const col of store.cols) {
          const raw = row[col.name];
          if (col.kind === "blob" && isEnvelope(raw)) {
            if (visit(raw)) return true;
          } else if (col.kind === "json" && typeof raw === "string") {
            try {
              for (const v of Object.values(JSON.parse(raw) as Record<string, unknown>)) if (isEnvelope(v) && visit(v)) return true;
            } catch { /* not JSON — skip */ }
          }
        }
      }
    }
    return false;
  }

  async #hasAnyEncrypted(): Promise<boolean> {
    return this.#eachEncryptedValue(() => true);
  }

  /** V4-S1 — the FIRST stored secret the runtime key cannot decrypt (current or previous), or null. */
  async #firstUndecryptable(): Promise<string | null> {
    let bad: string | null = null;
    await this.#eachEncryptedValue((v) => {
      if (!this.box.canDecrypt(v)) { bad = v; return true; }
      return false;
    });
    return bad;
  }

  /** V4-S1 — the FIRST stored secret NOT decryptable under the CURRENT key alone (a value still under a
   *  previous key ⇒ rotation incomplete), or null when every value is under the current key. */
  async #firstNotUnderCurrentKey(): Promise<string | null> {
    let bad: string | null = null;
    await this.#eachEncryptedValue((v) => {
      if (!this.box.canDecryptWithCurrent(v)) { bad = v; return true; }
      return false;
    });
    return bad;
  }

  async hasEncryptedSecrets(): Promise<boolean> {
    return this.#hasAnyEncrypted();
  }

  /**
   * Validate the runtime key against the encrypted state. Never auto-generates a key over existing
   * encrypted data; a mismatch is reported explicitly (the caller must NOT report healthy).
   * V4-S1 — proves EVERY stored secret decrypts (not one sample): a single undecryptable row is a
   * mismatch, so health is never reported fully-healthy while any secret is unreadable.
   */
  async validate(): Promise<SecretsKeyStatus> {
    const stored = await this.#storedFingerprint();
    const hasEncrypted = await this.#hasAnyEncrypted();
    const actual = this.box.fingerprint;

    if (stored && stored !== actual) {
      return { state: "key_mismatch", reason: "the database was encrypted with a different key (fingerprint mismatch)", expected: stored, actual };
    }
    // Fingerprint absent OR matches — but PROVE the key decrypts ALL the stored data, every store.
    if (hasEncrypted) {
      const undecryptable = await this.#firstUndecryptable();
      if (undecryptable) {
        return { state: "key_mismatch", reason: "at least one stored secret cannot be decrypted with the provided key", expected: stored, actual };
      }
      if (!stored) await this.#setFingerprint(actual); // adopt the fingerprint for a legacy encrypted DB
      return { state: "ok", reason: "key validated against ALL stored encrypted secrets", fingerprint: actual };
    }
    // No encrypted secrets. A fresh (or not-yet-encrypting) install: record the fingerprint.
    if (!stored) {
      await this.#setFingerprint(actual);
      return { state: "fresh", reason: "no encrypted secrets yet — key fingerprint recorded", fingerprint: actual };
    }
    return { state: "ok", reason: "no encrypted secrets; fingerprint already recorded", fingerprint: stored };
  }

  /** V4-S1 — the current non-terminal rotation (reencrypting/verifying), or null. */
  async #activeRotation(): Promise<{ id: string; to_fingerprint: string; from_fingerprint: string | null; state: SecretRotationState; progress: string } | undefined> {
    return this.db
      .selectFrom("secret_rotations")
      .select(["id", "to_fingerprint", "from_fingerprint", "state", "progress"])
      .where("state", "in", ["reencrypting", "verifying"])
      .orderBy("started_at", "desc")
      .executeTakeFirst();
  }

  /** Public status for health/diagnostics — is a rotation in flight, and toward which key? */
  async rotationStatus(): Promise<{ inProgress: boolean; id?: string; state?: SecretRotationState; toFingerprint?: string }> {
    const active = await this.#activeRotation();
    if (!active) return { inProgress: false };
    return { inProgress: true, id: active.id, state: active.state, toFingerprint: active.to_fingerprint };
  }

  async #setRotation(id: string, state: SecretRotationState, progress: string[], extra: { reason?: string; completed?: boolean } = {}): Promise<void> {
    await this.db
      .updateTable("secret_rotations")
      .set({ state, progress: JSON.stringify({ doneStores: progress }), updated_at: nowIso(), ...(extra.reason ? { reason: extra.reason } : {}), ...(extra.completed ? { completed_at: nowIso() } : {}) })
      .where("id", "=", id)
      .execute();
  }

  /** Re-encrypt one store's secrets under the current key (idempotent). Returns values touched. */
  async #reencryptStore(store: (typeof SECRET_STORES)[number]): Promise<number> {
    let values = 0;
    let query = this.db.selectFrom(store.table as never).selectAll();
    if (store.keys) query = query.where(store.idCol as never, "in", store.keys as never);
    if (store.table === "config_docs") query = query.where("kind" as never, "=", "configuration-restore-point-sealed" as never);
    const rows = await query.execute();
    for (const row of rows as Record<string, unknown>[]) {
      const id = row[store.idCol];
      const update: Record<string, string> = {};
      for (const col of store.cols) {
        const raw = row[col.name];
        if (col.kind === "blob" && isEnvelope(raw)) {
          update[col.name] = this.box.reencrypt(raw);
          values++;
        } else if (col.kind === "json" && typeof raw === "string") {
          try {
            const obj = JSON.parse(raw) as Record<string, unknown>;
            let touched = false;
            for (const [k, v] of Object.entries(obj)) {
              if (isEnvelope(v)) { obj[k] = this.box.reencrypt(v); touched = true; values++; }
            }
            if (touched) update[col.name] = JSON.stringify(obj);
          } catch { /* not JSON */ }
        }
      }
      if (Object.keys(update).length > 0) {
        let write = this.db.updateTable(store.table as never).set(update as never).where(store.idCol as never, "=", id as never);
        // Settings edits must not be overwritten by an older rotation snapshot.
        if (store.keys) write = write.where("value" as never, "=", row["value"] as never);
        if (store.table === "config_docs") write = write.where("content" as never, "=", row["content"] as never);
        const result = await write.executeTakeFirst();
        if (store.keys && Number(result.numUpdatedRows) !== 1)
          throw new Error("Secret settings changed during rotation; resume the rotation");
      }
    }
    return values;
  }

  /**
   * V4-S1 — DURABLE, RESUMABLE rotation to the CURRENT key. A rotation record tracks per-store progress
   * so a crash can be resumed; every store is VERIFIED under the new key alone; and the key fingerprint
   * is flipped ONLY after that verification passes. Run with `previousMasterKeys` set so old data
   * decrypts. Idempotent — re-running (or resuming) is safe (reencrypt is idempotent).
   */
  async rotate(): Promise<{ tables: number; values: number; fingerprint: string; rotationId: string }> {
    const to = this.box.fingerprint;
    const from = await this.#storedFingerprint();

    // Find or start the durable rotation record for THIS target key.
    let active = await this.#activeRotation();
    if (active && active.to_fingerprint !== to) {
      // a rotation toward a DIFFERENT key was in flight — the runtime key changed again mid-rotation.
      // Fail the stale record (its target is no longer the current key) and start a fresh one.
      await this.#setRotation(active.id, "failed", [], { reason: `superseded by rotation toward ${to}` });
      active = undefined;
    }
    let rotationId: string;
    let done: string[];
    if (active) {
      rotationId = active.id;
      done = (JSON.parse(active.progress) as { doneStores?: string[] }).doneStores ?? [];
      await this.#setRotation(rotationId, "reencrypting", done);
    } else {
      rotationId = randomUUID();
      done = [];
      const now = nowIso();
      await this.db.insertInto("secret_rotations").values({ id: rotationId, from_fingerprint: from, to_fingerprint: to, state: "reencrypting", progress: JSON.stringify({ doneStores: [] }), reason: null, started_at: now, updated_at: now, completed_at: null }).execute();
    }

    // Re-encrypt every store, recording progress so a resume skips completed stores.
    let values = 0;
    for (const store of SECRET_STORES) {
      if (done.includes(store.table)) continue;
      values += await this.#reencryptStore(store);
      done.push(store.table);
      await this.#setRotation(rotationId, "reencrypting", done);
    }

    // VERIFY every stored secret decrypts under the NEW key ALONE before flipping the fingerprint.
    await this.#setRotation(rotationId, "verifying", done);
    const straggler = await this.#firstNotUnderCurrentKey();
    if (straggler) {
      await this.#setRotation(rotationId, "failed", done, { reason: "a secret is not decryptable under the new key after re-encryption" });
      throw new Error("secret rotation verification failed: a stored secret is not under the new key");
    }

    // FLIP the fingerprint — the ONLY point at which the deployment commits to the new key.
    await this.#setFingerprint(to);
    await this.#setRotation(rotationId, "complete", done, { completed: true });
    return { tables: SECRET_STORES.length, values, fingerprint: to, rotationId };
  }

  /**
   * V4-S1 — on startup, RESUME any rotation the process crashed in the middle of. Safe to call always;
   * a no-op when nothing is pending. Requires the runtime box to carry the previous key (so old-key
   * rows still decrypt); if it cannot complete, verification fails and validate() then reports the
   * undecryptable rows so health stays degraded — never a silent mixed-key "healthy".
   */
  async resumeRotationIfPending(): Promise<{ resumed: boolean; rotationId?: string }> {
    const active = await this.#activeRotation();
    if (!active) return { resumed: false };
    // only resume a rotation toward the CURRENT runtime key; a stale target is failed by rotate().
    await this.rotate().catch(() => undefined); // errors are captured in the rotation record + validate()
    return { resumed: true, rotationId: active.id };
  }
}
