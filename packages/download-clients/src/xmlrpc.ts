/**
 * Minimal XML-RPC codec for rTorrent (master TODO 92). Only the value types rTorrent uses are
 * supported (string, int/i4/i8, boolean, double, base64, array, struct). Parsing is a bounded
 * recursive descent over the response text; no entities beyond the XML five are decoded and no
 * DOCTYPE/entity expansion is ever processed.
 */
export type XmlRpcValue =
  string | number | boolean | Uint8Array | XmlRpcValue[] | { [key: string]: XmlRpcValue };

export class XmlRpcBase64 {
  constructor(readonly bytes: Uint8Array) {}
}

export class XmlRpcFault extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message);
    this.name = "XmlRpcFault";
  }
}

const escape = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function encodeValue(value: XmlRpcValue | XmlRpcBase64): string {
  if (value instanceof XmlRpcBase64)
    return `<value><base64>${Buffer.from(value.bytes).toString("base64")}</base64></value>`;
  if (typeof value === "string") return `<value><string>${escape(value)}</string></value>`;
  if (typeof value === "boolean") return `<value><boolean>${value ? 1 : 0}</boolean></value>`;
  if (typeof value === "number")
    return Number.isInteger(value)
      ? `<value><i8>${value}</i8></value>`
      : `<value><double>${value}</double></value>`;
  if (value instanceof Uint8Array)
    return `<value><base64>${Buffer.from(value).toString("base64")}</base64></value>`;
  if (Array.isArray(value))
    return `<value><array><data>${value.map(encodeValue).join("")}</data></array></value>`;
  return `<value><struct>${Object.entries(value)
    .map(([key, member]) => `<member><name>${escape(key)}</name>${encodeValue(member)}</member>`)
    .join("")}</struct></value>`;
}

export function encodeMethodCall(method: string, params: (XmlRpcValue | XmlRpcBase64)[]): string {
  if (!/^[A-Za-z0-9_.]+$/.test(method)) throw new Error("Invalid XML-RPC method name");
  return `<?xml version="1.0"?><methodCall><methodName>${method}</methodName><params>${params
    .map((param) => `<param>${encodeValue(param)}</param>`)
    .join("")}</params></methodCall>`;
}

const unescape = (value: string) =>
  value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, "&");

class Reader {
  #pos = 0;
  #depth = 0;
  constructor(private readonly text: string) {
    if (/<!DOCTYPE|<!ENTITY/i.test(text))
      throw new Error("XML-RPC response with DOCTYPE/ENTITY refused");
  }
  #skip() {
    while (this.#pos < this.text.length) {
      const rest = this.text.slice(this.#pos);
      const ws = /^\s+/.exec(rest);
      if (ws) {
        this.#pos += ws[0].length;
        continue;
      }
      if (rest.startsWith("<?")) {
        const end = this.text.indexOf("?>", this.#pos);
        if (end < 0) throw new Error("Malformed XML-RPC response");
        this.#pos = end + 2;
        continue;
      }
      break;
    }
  }
  peekTag(): string | null {
    this.#skip();
    const match = /^<(\/?)([A-Za-z0-9]+)\s*(\/?)>/.exec(this.text.slice(this.#pos));
    return match ? `${match[1]}${match[2]}${match[3]}` : null;
  }
  open(name: string) {
    this.#skip();
    const tag = `<${name}>`;
    if (!this.text.startsWith(tag, this.#pos))
      throw new Error(`Malformed XML-RPC response: expected ${tag}`);
    this.#pos += tag.length;
  }
  close(name: string) {
    this.#skip();
    const tag = `</${name}>`;
    if (!this.text.startsWith(tag, this.#pos))
      throw new Error(`Malformed XML-RPC response: expected ${tag}`);
    this.#pos += tag.length;
  }
  textUntil(name: string): string {
    const end = this.text.indexOf(`</${name}>`, this.#pos);
    if (end < 0) throw new Error(`Malformed XML-RPC response: unterminated ${name}`);
    const raw = this.text.slice(this.#pos, end);
    this.#pos = end;
    return unescape(raw);
  }
  value(): XmlRpcValue {
    if (++this.#depth > 32) throw new Error("XML-RPC response nests too deeply");
    try {
      if (this.peekTag() === "value/") {
        this.open("value/");
        return "";
      }
      this.open("value");
      const tag = this.peekTag();
      let result: XmlRpcValue;
      if (tag === null || tag === "/value") {
        result = this.textUntil("value"); // untyped value is a string
      } else if (tag === "string/") {
        this.open("string/");
        result = "";
      } else if (tag === "string") {
        this.open("string");
        result = this.textUntil("string");
        this.close("string");
      } else if (tag === "int" || tag === "i4" || tag === "i8") {
        this.open(tag);
        result = Number(this.textUntil(tag).trim());
        this.close(tag);
      } else if (tag === "double") {
        this.open("double");
        result = Number(this.textUntil("double").trim());
        this.close("double");
      } else if (tag === "boolean") {
        this.open("boolean");
        result = this.textUntil("boolean").trim() === "1";
        this.close("boolean");
      } else if (tag === "base64") {
        this.open("base64");
        result = new Uint8Array(Buffer.from(this.textUntil("base64").trim(), "base64"));
        this.close("base64");
      } else if (tag === "array") {
        this.open("array");
        this.open("data");
        const items: XmlRpcValue[] = [];
        while (this.peekTag() === "value" || this.peekTag() === "value/") items.push(this.value());
        if (this.peekTag() === "data/") this.open("data/");
        else this.close("data");
        this.close("array");
        result = items;
      } else if (tag === "struct") {
        this.open("struct");
        const out: { [key: string]: XmlRpcValue } = {};
        while (this.peekTag() === "member") {
          this.open("member");
          this.open("name");
          const key = this.textUntil("name");
          this.close("name");
          out[key] = this.value();
          this.close("member");
        }
        this.close("struct");
        result = out;
      } else throw new Error(`Unsupported XML-RPC type <${tag}>`);
      this.close("value");
      return result;
    } finally {
      this.#depth--;
    }
  }
}

export function decodeMethodResponse(text: string): XmlRpcValue {
  const reader = new Reader(text);
  reader.open("methodResponse");
  if (reader.peekTag() === "fault") {
    reader.open("fault");
    const fault = reader.value() as { faultCode?: number; faultString?: string };
    throw new XmlRpcFault(
      Number(fault.faultCode ?? -1),
      String(fault.faultString ?? "XML-RPC fault")
    );
  }
  reader.open("params");
  reader.open("param");
  const value = reader.value();
  reader.close("param");
  reader.close("params");
  reader.close("methodResponse");
  return value;
}
