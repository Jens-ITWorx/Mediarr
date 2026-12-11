import { randomUUID } from "node:crypto";
import type { Db, UsersTable } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import { hashPassword } from "./passwords.js";

export async function countUsers(db: Db): Promise<number> {
  const row = await db
    .selectFrom("users")
    .select((eb) => eb.fn.countAll<number>().as("n"))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}

export async function findUserByUsername(db: Db, username: string): Promise<UsersTable | undefined> {
  return db
    .selectFrom("users")
    .selectAll()
    .where("username", "=", username.toLowerCase())
    .executeTakeFirst();
}

export async function findUserById(db: Db, id: string): Promise<UsersTable | undefined> {
  return db.selectFrom("users").selectAll().where("id", "=", id).executeTakeFirst();
}

export async function createUser(
  db: Db,
  input: { username: string; password: string; role: "admin" | "operator" | "user" }
): Promise<UsersTable> {
  const now = nowIso();
  const user: UsersTable = {
    id: randomUUID(),
    username: input.username.toLowerCase(),
    password_hash: await hashPassword(input.password),
    role: input.role,
    created_at: now,
    updated_at: now,
    disabled_at: null,
  };
  await db.insertInto("users").values(user).execute();
  return user;
}
