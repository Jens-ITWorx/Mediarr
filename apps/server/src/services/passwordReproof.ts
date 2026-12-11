import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import type { Db } from "@mediarr/database";
import { LoginRateLimiter } from "./loginRateLimit.js";
import { verifyPassword } from "./passwords.js";

/** Password confirmation on an already authenticated session is not a second login. All
 * reproof routes share one actor-bound bucket, so switching routes cannot restart guessing.
 * Success clears only that reproof pair, never the account's password-login lock or IP history.
 */
export async function requirePasswordReproof(
  db: Db,
  input: { ip: string; actorId: string; passwordHash: string | null | undefined; password: string },
  invalidMessage: ConstructorParameters<typeof AppError>[1] = applicationMessage(
    "apiMessage.invalid_credentials_7ec371a97f"
  )
): Promise<void> {
  const limiter = new LoginRateLimiter(db);
  const bucket = `password-reprove:${input.actorId}`;
  const retryAfterSeconds = await limiter.check(input.ip, bucket);
  if (retryAfterSeconds > 0)
    throw new AppError(
      ErrorCode.RATE_LIMITED,
      applicationMessage("apiMessage.too_many_failed_attempts_e24ae5a057"),
      429,
      { retryAfterSeconds }
    );
  if (!input.passwordHash || !(await verifyPassword(input.passwordHash, input.password))) {
    await limiter.recordFailure(input.ip, bucket);
    // A typo does not expire or invalidate the caller's valid session.
    throw new AppError(ErrorCode.INVALID_CREDENTIALS, invalidMessage, 403);
  }
  await limiter.recordSuccess(input.ip, bucket);
}
