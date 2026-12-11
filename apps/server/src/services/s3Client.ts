import { createHash, createHmac } from "node:crypto";
import { rmSync } from "node:fs";
import type { OffsiteBackupConfig } from "@mediarr/config";
import { HttpRequestError, type SafeHttpClient, type SafeResponse } from "@mediarr/networking";

/**
 * Minimal S3-compatible client for the offsite backup target: AWS Signature Version 4 over the
 * shared SafeHttpClient (SSRF policy, deadlines, bounded responses). Only the object operations a
 * backup needs exist; redirects are refused because a signed request must not change hosts.
 */
export const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");

const sha256Hex = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string) =>
  createHmac("sha256", key).update(data).digest();

/** RFC 3986 encoding as SigV4 requires: everything except unreserved characters. */
export function sigV4Encode(value: string, keepSlash = false): string {
  return [...Buffer.from(value, "utf8")]
    .map((byte) => {
      const char = String.fromCharCode(byte);
      if (/[A-Za-z0-9\-_.~]/.test(char) || (keepSlash && char === "/")) return char;
      return `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
}

export interface SigV4Request {
  method: string;
  host: string;
  path: string;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  payloadSha256: string;
}

export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
}

/** Returns every header to send, including Authorization, x-amz-date and x-amz-content-sha256. */
export function signV4(
  request: SigV4Request,
  credentials: SigV4Credentials,
  now: Date
): Record<string, string> {
  const amzDate = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  const date = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    ...request.headers,
    host: request.host,
    "x-amz-content-sha256": request.payloadSha256,
    "x-amz-date": amzDate,
  };
  const canonical = Object.entries(headers)
    .map(([name, value]) => [name.toLowerCase(), value.trim().replace(/\s+/g, " ")] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const signedHeaders = canonical.map(([name]) => name).join(";");
  const query = Object.entries(request.query ?? {})
    .map(([key, value]) => [sigV4Encode(key), sigV4Encode(value)] as const)
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
  const canonicalRequest = [
    request.method,
    sigV4Encode(request.path, true),
    query,
    canonical.map(([name, value]) => `${name}:${value}\n`).join(""),
    signedHeaders,
    request.payloadSha256,
  ].join("\n");
  const scope = `${date}/${credentials.region}/s3/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(
    hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, date), credentials.region), "s3"),
    "aws4_request"
  );
  const signature = createHmac("sha256", signingKey).update(stringToSign).digest("hex");
  const { host: _host, ...sent } = headers;
  return {
    ...sent,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

function xmlValues(xml: string, tag: string): string[] {
  const decode = (value: string) =>
    value
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&");
  return [...xml.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, "g"))].map((m) => decode(m[1]!));
}

const xmlEscape = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const RETRY_ATTEMPTS = 3;
/** Network failures (no status), throttling and server errors are worth another signed attempt. */
const retryable = (status: number | null) =>
  status === null || status === 429 || (status >= 500 && status < 600);

export class S3RequestError extends Error {
  constructor(
    message: string,
    readonly statusCode: number | null
  ) {
    super(message);
    this.name = "S3RequestError";
  }
}

export interface S3Object {
  key: string;
  sizeBytes: number;
  lastModified: string | null;
}

export class S3Client {
  readonly #endpoint: URL;
  readonly #credentials: SigV4Credentials;

  constructor(
    private readonly http: SafeHttpClient,
    private readonly config: Pick<
      OffsiteBackupConfig,
      "endpoint" | "bucket" | "region" | "addressing" | "accessKeyId" | "secretAccessKey"
    >,
    private readonly now: () => Date = () => new Date()
  ) {
    this.#endpoint = new URL(config.endpoint);
    this.#credentials = {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey.reveal(),
      region: config.region,
    };
  }

  #target(key: string): { url: URL; host: string; path: string } {
    const objectPath = key ? `/${key}` : "/";
    if (this.config.addressing === "virtual") {
      const url = new URL(this.#endpoint);
      url.hostname = `${this.config.bucket}.${url.hostname}`;
      return { url, host: url.host, path: objectPath };
    }
    return {
      url: new URL(this.#endpoint),
      host: this.#endpoint.host,
      path: `/${this.config.bucket}${objectPath}`,
    };
  }

  #prepare(
    method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE",
    key: string,
    options: { query?: Record<string, string>; body?: Buffer; headers?: Record<string, string> }
  ) {
    const target = this.#target(key);
    const headers = signV4(
      {
        method,
        host: target.host,
        path: target.path,
        ...(options.query ? { query: options.query } : {}),
        ...(options.headers ? { headers: options.headers } : {}),
        payloadSha256: options.body ? sha256Hex(options.body) : EMPTY_SHA256,
      },
      this.#credentials,
      this.now()
    );
    const url = new URL(target.url);
    url.pathname = sigV4Encode(target.path, true);
    url.search = new URLSearchParams(options.query ?? {}).toString();
    return { url, headers };
  }

  async #send(
    method: "GET" | "HEAD" | "PUT" | "POST" | "DELETE",
    key: string,
    options: {
      query?: Record<string, string>;
      body?: Buffer;
      headers?: Record<string, string>;
      allow404?: boolean;
    } = {}
  ): Promise<SafeResponse | null> {
    // POST (create/complete multipart) is not idempotent; everything else is retried here,
    // re-signed per attempt so a retry never carries an expired signature date.
    const attempts = method === "POST" ? 1 : RETRY_ATTEMPTS;
    for (let attempt = 1; ; attempt++) {
      const { url, headers } = this.#prepare(method, key, options);
      let response: SafeResponse;
      try {
        response = await this.http.request(url, {
          method,
          headers,
          redirect: "manual",
          timeoutMs: 10 * 60_000,
          ...(options.body ? { body: options.body } : {}),
        });
      } catch (error) {
        if (error instanceof HttpRequestError && error.statusCode === 404 && options.allow404)
          return null;
        const failure =
          error instanceof HttpRequestError
            ? new S3RequestError(
                `S3 ${method} failed with HTTP ${error.statusCode ?? "error"}`,
                error.statusCode ?? null
              )
            : new S3RequestError(`S3 ${method} failed: ${(error as Error).message}`, null);
        if (attempt < attempts && retryable(failure.statusCode)) continue;
        throw failure;
      }
      if (response.statusCode === 404 && options.allow404) return null;
      if (response.statusCode >= 200 && response.statusCode < 300) return response;
      if (attempt < attempts && retryable(response.statusCode)) continue;
      throw new S3RequestError(
        `S3 ${method} failed with HTTP ${response.statusCode}`,
        response.statusCode
      );
    }
  }

  async putObject(key: string, body: Buffer): Promise<void> {
    await this.#send("PUT", key, { body, headers: { "content-type": "application/octet-stream" } });
  }

  async createMultipartUpload(key: string): Promise<string> {
    const response = await this.#send("POST", key, { query: { uploads: "" } });
    const uploadId = xmlValues(response!.text(), "UploadId")[0];
    if (!uploadId) throw new S3RequestError("S3 did not return an UploadId", null);
    return uploadId;
  }

  async uploadPart(key: string, uploadId: string, partNumber: number, body: Buffer) {
    const response = await this.#send("PUT", key, {
      query: { partNumber: String(partNumber), uploadId },
      body,
    });
    const etag = response!.headers.etag;
    const value = Array.isArray(etag) ? etag[0] : etag;
    if (!value) throw new S3RequestError("S3 did not return a part ETag", null);
    return value;
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: { partNumber: number; etag: string }[]
  ): Promise<void> {
    const body = Buffer.from(
      `<CompleteMultipartUpload>${parts
        .map(
          (part) =>
            `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${xmlEscape(part.etag)}</ETag></Part>`
        )
        .join("")}</CompleteMultipartUpload>`
    );
    const response = await this.#send("POST", key, {
      query: { uploadId },
      body,
      headers: { "content-type": "application/xml" },
    });
    // S3 may report a failed completion inside a 200 response.
    if (/<Error>/.test(response!.text()))
      throw new S3RequestError("S3 rejected the multipart completion", 200);
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    await this.#send("DELETE", key, { query: { uploadId }, allow404: true });
  }

  async headObject(key: string): Promise<{ sizeBytes: number } | null> {
    const response = await this.#send("HEAD", key, { allow404: true });
    if (!response) return null;
    const length = response.headers["content-length"];
    return { sizeBytes: Number(Array.isArray(length) ? length[0] : (length ?? 0)) };
  }

  /** Streams an object to a new file, bounded by its HEAD size (never the client's buffer cap). */
  async getObjectToFile(key: string, destination: string): Promise<number> {
    const head = await this.headObject(key);
    if (!head) throw new S3RequestError("S3 object not found", 404);
    for (let attempt = 1; ; attempt++) {
      const { url, headers } = this.#prepare("GET", key, {});
      try {
        const result = await this.http.downloadToFile(url, destination, {
          headers,
          redirect: "manual",
          timeoutMs: 60 * 60_000,
          maxResponseBytes: head.sizeBytes + 1,
        });
        if (result.bytesWritten !== head.sizeBytes)
          throw new S3RequestError("S3 GET returned a different size than HEAD", result.statusCode);
        return result.bytesWritten;
      } catch (error) {
        const failure =
          error instanceof S3RequestError
            ? error
            : error instanceof HttpRequestError
              ? new S3RequestError(
                  `S3 GET failed with HTTP ${error.statusCode ?? "error"}`,
                  error.statusCode ?? null
                )
              : new S3RequestError(`S3 GET failed: ${(error as Error).message}`, null);
        rmSync(destination, { force: true });
        if (attempt < RETRY_ATTEMPTS && retryable(failure.statusCode)) continue;
        throw failure;
      }
    }
  }

  async listObjects(prefix: string, limit = 1000): Promise<S3Object[]> {
    const objects: S3Object[] = [];
    let token: string | undefined;
    do {
      const query: Record<string, string> = { "list-type": "2", prefix, "max-keys": "1000" };
      if (token) query["continuation-token"] = token;
      const xml = (await this.#send("GET", "", { query }))!.text();
      for (const block of xml.match(/<Contents>[\s\S]*?<\/Contents>/g) ?? []) {
        const key = xmlValues(block, "Key")[0];
        if (!key) continue;
        objects.push({
          key,
          sizeBytes: Number(xmlValues(block, "Size")[0] ?? 0),
          lastModified: xmlValues(block, "LastModified")[0] ?? null,
        });
      }
      token =
        xmlValues(xml, "IsTruncated")[0] === "true"
          ? xmlValues(xml, "NextContinuationToken")[0]
          : undefined;
    } while (token && objects.length < limit);
    return objects.slice(0, limit);
  }
}
