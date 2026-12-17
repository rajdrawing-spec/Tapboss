/**
 * Cloudflare R2 backend for ObjectStorageService.
 *
 * Enabled when all four of these are set:
 *   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
 *
 * Objects keep their existing /objects/... paths in the database. In the
 * bucket, private objects live under "objects/" and public assets under
 * "public/" (override with R2_PRIVATE_PREFIX / R2_PUBLIC_PREFIX).
 *
 * R2 speaks the S3 API; requests are signed with aws4fetch (SigV4).
 */

import { PassThrough, Readable } from "node:stream";
import { AwsClient } from "aws4fetch";

/** Factory for the caller's "not found" error, so `instanceof` checks keep working. */
export type NotFoundFactory = () => Error;

export interface R2Config {
  accountId: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  privatePrefix: string;
  publicPrefix: string;
  endpoint?: string;
}

function cleanPrefix(value: string | undefined, fallback: string): string {
  const v = (value ?? fallback).trim().replace(/^\/+|\/+$/g, "");
  return v ? `${v}/` : "";
}

export function r2ConfigFromEnv(env: NodeJS.ProcessEnv = process.env): R2Config | null {
  const accountId = env.R2_ACCOUNT_ID?.trim();
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();
  const bucket = env.R2_BUCKET?.trim();
  if (!accountId || !accessKeyId || !secretAccessKey || !bucket) return null;
  return {
    accountId,
    accessKeyId,
    secretAccessKey,
    bucket,
    privatePrefix: cleanPrefix(env.R2_PRIVATE_PREFIX, "objects"),
    publicPrefix: cleanPrefix(env.R2_PUBLIC_PREFIX, "public"),
    endpoint: env.R2_ENDPOINT?.trim() || undefined,
  };
}

export class R2Client {
  private readonly aws: AwsClient;
  private readonly base: string;

  constructor(
    readonly config: R2Config,
    readonly notFound: NotFoundFactory = () => new Error("Object not found"),
    fetchImpl?: typeof fetch,
  ) {
    this.aws = new AwsClient({
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
      service: "s3",
      region: "auto",
      ...(fetchImpl ? { fetch: fetchImpl } : {}),
    } as ConstructorParameters<typeof AwsClient>[0]);
    const endpoint = (config.endpoint || `https://${config.accountId}.r2.cloudflarestorage.com`).replace(/\/$/, "");
    this.base = `${endpoint}/${encodeURIComponent(config.bucket)}`;
  }

  url(key: string): string {
    return `${this.base}/${key.split("/").map(encodeURIComponent).join("/")}`;
  }

  request(method: string, key: string, init: { headers?: Record<string, string>; body?: Uint8Array } = {}) {
    return this.aws.fetch(this.url(key), { method, headers: init.headers, body: init.body });
  }

  file(name: string, key: string): R2ObjectFile {
    return new R2ObjectFile(name, key, this);
  }
}

export interface R2ObjectMetadata {
  contentType?: string;
  size?: number;
  metadata?: Record<string, string>;
}

/** Same surface as LocalObjectFile, so callers don't care which backend is active. */
export class R2ObjectFile {
  constructor(
    public readonly name: string,
    readonly key: string,
    private readonly client: R2Client,
  ) {}

  private async head(): Promise<Response | null> {
    const res = await this.client.request("HEAD", this.key);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`R2 HEAD ${this.key} failed: ${res.status}`);
    return res;
  }

  async exists(): Promise<[boolean]> {
    return [(await this.head()) !== null];
  }

  async getMetadata(): Promise<[R2ObjectMetadata]> {
    const res = await this.head();
    if (!res) throw this.client.notFound();
    const len = res.headers.get("content-length");
    return [
      {
        contentType: res.headers.get("content-type") || undefined,
        size: len ? Number(len) : undefined,
      },
    ];
  }

  createReadStream(): NodeJS.ReadableStream {
    const out = new PassThrough();
    this.client
      .request("GET", this.key)
      .then((res) => {
        if (res.status === 404) {
          out.destroy(this.client.notFound());
          return;
        }
        if (!res.ok || !res.body) {
          out.destroy(new Error(`R2 GET ${this.key} failed: ${res.status}`));
          return;
        }
        Readable.fromWeb(res.body as import("node:stream/web").ReadableStream).pipe(out);
      })
      .catch((err) => out.destroy(err));
    return out;
  }

  async download(): Promise<[Buffer]> {
    const res = await this.client.request("GET", this.key);
    if (res.status === 404) throw this.client.notFound();
    if (!res.ok) throw new Error(`R2 GET ${this.key} failed: ${res.status}`);
    return [Buffer.from(await res.arrayBuffer())];
  }

  async save(buffer: Buffer, options: { contentType?: string } = {}): Promise<void> {
    const res = await this.client.request("PUT", this.key, {
      headers: { "content-type": options.contentType || "application/octet-stream" },
      body: new Uint8Array(buffer),
    });
    if (!res.ok) throw new Error(`R2 PUT ${this.key} failed: ${res.status}`);
  }

  async delete(): Promise<void> {
    if (!(await this.head())) throw this.client.notFound();
    const res = await this.client.request("DELETE", this.key);
    if (!res.ok && res.status !== 204) throw new Error(`R2 DELETE ${this.key} failed: ${res.status}`);
  }
}
