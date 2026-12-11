import { randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import { AppError, ErrorCode } from "@mediarr/contracts";

/** OWASP-recommended argon2id parameters (m=19MiB, t=2, p=1). */
const ARGON2_OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };

/**
 * D14 — argon2 costs ~19 MiB and tens of milliseconds per call. An unauthenticated login flood
 * must not be able to run hundreds of them at once (memory + libuv pool exhaustion), so at most
 * `ARGON2_MAX_IN_FLIGHT` verifications run concurrently and at most `ARGON2_MAX_QUEUED` wait;
 * beyond that the caller gets a 429 instead of an unbounded queue.
 *
 * Hashing (user create, password change, the one-time dummy hash) has its own small pool, so a
 * sign-in flood never 429s account administration.
 */
export const ARGON2_MAX_IN_FLIGHT = 4;
export const ARGON2_MAX_QUEUED = 64;
export const ARGON2_HASH_MAX_IN_FLIGHT = 1;
export const ARGON2_HASH_MAX_QUEUED = 32;

class Argon2Pool {
  inFlight = 0;
  readonly waiting: (() => void)[] = [];

  constructor(
    private readonly maxInFlight: number,
    private readonly maxQueued: number,
    private readonly busyMessage: string
  ) {}

  async run<T>(work: () => Promise<T>): Promise<T> {
    if (this.inFlight >= this.maxInFlight) {
      if (this.waiting.length >= this.maxQueued)
        throw new AppError(ErrorCode.RATE_LIMITED, this.busyMessage, 429, { retryAfterSeconds: 1 });
      // the releasing caller hands its slot over directly (inFlight stays unchanged)
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.inFlight++;
    }
    try {
      return await work();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.inFlight--;
    }
  }
}

const verifyPool = new Argon2Pool(
  ARGON2_MAX_IN_FLIGHT,
  ARGON2_MAX_QUEUED,
  "Too many concurrent sign-in attempts"
);
const hashPool = new Argon2Pool(
  ARGON2_HASH_MAX_IN_FLIGHT,
  ARGON2_HASH_MAX_QUEUED,
  "Password hashing is busy"
);

/** Test/diagnostic view of the verification limiter (and the separate hashing pool). */
export function argon2Load(): {
  inFlight: number;
  queued: number;
  hashing: { inFlight: number; queued: number };
} {
  return {
    inFlight: verifyPool.inFlight,
    queued: verifyPool.waiting.length,
    hashing: { inFlight: hashPool.inFlight, queued: hashPool.waiting.length },
  };
}

export function hashPassword(password: string): Promise<string> {
  return hashPool.run(() => hash(password, ARGON2_OPTIONS));
}

export async function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  return verifyPool.run(async () => {
    try {
      return await verify(passwordHash, password);
    } catch {
      return false; // malformed hash — treat as non-match, never as crash
    }
  });
}

let dummyHash: Promise<string> | null = null;

/**
 * D14 — spend the same argon2 verify cost as a real account for an unknown or disabled user, so
 * response timing is not a username oracle. Always resolves false.
 */
export async function verifyAgainstDummy(password: string): Promise<false> {
  dummyHash ??= hashPassword(randomBytes(32).toString("base64url"));
  let hashed: string;
  try {
    hashed = await dummyHash;
  } catch (error) {
    dummyHash = null;
    if (error instanceof AppError) throw error;
    return false;
  }
  await verifyPassword(hashed, password);
  return false;
}
