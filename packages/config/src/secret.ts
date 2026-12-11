const REDACTED = "[REDACTED]";

/**
 * Wrapper for sensitive string values. The raw value is only reachable through `.reveal()`;
 * every accidental serialization path (template literals, JSON.stringify, console.log/pino
 * object dumps, util.inspect) yields "[REDACTED]".
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  reveal(): string {
    return this.#value;
  }

  get length(): number {
    return this.#value.length;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return REDACTED;
  }
}

export function secret(value: string): Secret {
  return new Secret(value);
}
