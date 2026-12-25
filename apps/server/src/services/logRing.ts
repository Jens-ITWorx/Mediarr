import { sanitizeForEgress } from "@mediarr/networking";

export const LOG_LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"] as const;
export type LogLevelName = (typeof LOG_LEVELS)[number];
const LEVEL_BY_NUMBER: Readonly<Record<number, LogLevelName>> = {
  10: "trace",
  20: "debug",
  30: "info",
  40: "warn",
  50: "error",
  60: "fatal",
};

export interface LogEntry {
  seq: number;
  time: string;
  level: LogLevelName;
  msg: string;
  context: Record<string, unknown>;
}

const MAX_MESSAGE = 2_000;
const MAX_CONTEXT_JSON = 4_000;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * The most recent log lines of this process, for the log viewer. It is fed by pino's
 * `hooks.streamWrite`, so it sees each line after pino's own redaction, and every line passes
 * the egress sanitizer as well: the buffer never holds a credential pino did not know about.
 */
export class LogRing {
  private readonly entries: (LogEntry | undefined)[];
  private next = 0;
  private seq = 0;

  constructor(readonly capacity = 2_000) {
    this.entries = new Array<LogEntry | undefined>(capacity);
  }

  /** pino `hooks.streamWrite`: records the line and returns it unchanged. Never throws. */
  readonly tee = (line: string): string => {
    try {
      this.record(line);
    } catch {
      // A line the viewer cannot read is still written to the real log.
    }
    return line;
  };

  record(line: string): void {
    const parsed: unknown = JSON.parse(line);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
    const { level, time, msg, pid: _pid, hostname: _hostname, ...rest } = parsed as Record<string, unknown>;
    const name = typeof level === "number" ? LEVEL_BY_NUMBER[level] : undefined;
    if (!name) return;
    const message = sanitizeForEgress(typeof msg === "string" ? msg : "").value;
    let context = sanitizeForEgress(rest, { maxDepth: 8, maxNodes: 400 }).value as Record<string, unknown>;
    if (JSON.stringify(context).length > MAX_CONTEXT_JSON) context = { truncated: true };
    this.entries[this.next] = {
      seq: ++this.seq,
      time: new Date(typeof time === "number" ? time : Date.now()).toISOString(),
      level: name,
      msg: message.length > MAX_MESSAGE ? `${message.slice(0, MAX_MESSAGE)}…` : message,
      context,
    };
    this.next = (this.next + 1) % this.capacity;
  }

  /**
   * Oldest first, from `minLevel` up. A caller who may not see private content never receives a
   * line that mentions it, and with `maskIds` no item identifier either (a request id stays).
   */
  list(options: {
    minLevel: LogLevelName;
    limit: number;
    hide?: (entry: LogEntry) => boolean;
    maskIds: boolean;
  }): LogEntry[] {
    const floor = LOG_LEVELS.indexOf(options.minLevel);
    const ordered = [...this.entries.slice(this.next), ...this.entries.slice(0, this.next)].filter(
      (entry): entry is LogEntry => entry !== undefined && LOG_LEVELS.indexOf(entry.level) >= floor
    );
    const hide = options.hide;
    const visible = hide ? ordered.filter((entry) => !hide(entry)) : ordered;
    const page = visible.slice(-Math.max(1, options.limit));
    return options.maskIds ? page.map(maskIdentifiers) : page;
  }
}

function maskIdentifiers(entry: LogEntry): LogEntry {
  const { reqId, ...rest } = entry.context;
  const context = JSON.parse(JSON.stringify(rest).replace(UUID, "[id]")) as Record<string, unknown>;
  return {
    ...entry,
    msg: entry.msg.replace(UUID, "[id]"),
    context: reqId === undefined ? context : { reqId, ...context },
  };
}
