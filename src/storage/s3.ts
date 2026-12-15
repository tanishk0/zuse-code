// Streams checkpoint objects to S3-compatible storage; temporary downloads are caches, never the authoritative copy.
import { createReadStream, createWriteStream } from "node:fs";
import { bundleBytes } from "../../docker/sandbox/limits.js";
import { stat } from "node:fs/promises";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  S3Client, PutObjectCommand, GetObjectCommand, HeadBucketCommand, CreateBucketCommand,
  ListObjectsV2Command, DeleteObjectsCommand,
} from "@aws-sdk/client-s3";

export interface ObjectStorageOptions {
  endpoint?: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string; forcePathStyle?: boolean;
}
export function storageOptions(env: NodeJS.ProcessEnv = process.env): ObjectStorageOptions {
  if (!env.ZUSE_S3_BUCKET || !env.ZUSE_S3_ACCESS_KEY_ID || !env.ZUSE_S3_SECRET_ACCESS_KEY) {
    throw new Error("Set ZUSE_S3_BUCKET, ZUSE_S3_ACCESS_KEY_ID and ZUSE_S3_SECRET_ACCESS_KEY.");
  }
  if (env.ZUSE_S3_ENDPOINT) {
    const endpoint = new URL(env.ZUSE_S3_ENDPOINT);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
    if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
        (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && local))) {
      throw new Error("Object storage requires HTTPS; HTTP is allowed only on localhost for development.");
    }
  }
  return { bucket: env.ZUSE_S3_BUCKET, endpoint: env.ZUSE_S3_ENDPOINT, region: env.ZUSE_S3_REGION ?? "us-east-1",
    accessKeyId: env.ZUSE_S3_ACCESS_KEY_ID, secretAccessKey: env.ZUSE_S3_SECRET_ACCESS_KEY,
    forcePathStyle: env.ZUSE_S3_FORCE_PATH_STYLE === "true" };
}
export class ObjectStorage {
  readonly client: S3Client;
  constructor(readonly options: ObjectStorageOptions) {
    this.client = new S3Client({ endpoint: options.endpoint, region: options.region,
      credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey },
      forcePathStyle: options.forcePathStyle, requestChecksumCalculation: "WHEN_REQUIRED", maxAttempts: 2 });
  }
  ready() { return this.client.send(new HeadBucketCommand({ Bucket: this.options.bucket })); }
  async initialize() {
    try { await this.ready(); }
    catch (error) {
      if ((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode !== 404) throw error;
      await this.client.send(new CreateBucketCommand({ Bucket: this.options.bucket,
        ...(this.options.region !== "us-east-1" ? { CreateBucketConfiguration: { LocationConstraint: this.options.region as "eu-west-1" } } : {}) }));
    }
  }
  async putFile(key: string, file: string) {
    const size = (await stat(file)).size;
    if (size > bundleBytes) throw new Error("Checkpoint exceeds the object upload limit.");
    await this.client.send(new PutObjectCommand({ Bucket: this.options.bucket, Key: key, Body: createReadStream(file),
      ContentLength: size, ContentType: key.endsWith(".bundle") ? "application/octet-stream" : "application/x-tar", IfNoneMatch: "*" }));
  }
  async putText(key: string, text: string) {
    if (Buffer.byteLength(text) > 64 * 1024 * 1024) throw new Error("History exceeds 64 MiB.");
    await this.client.send(new PutObjectCommand({ Bucket: this.options.bucket, Key: key, Body: text,
      ContentType: "application/x-ndjson", IfNoneMatch: "*" }));
  }
  async download(key: string, file: string, maxBytes = bundleBytes) {
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.options.bucket, Key: key }));
    if (!result.Body) throw new Error("Object storage returned an empty response.");
    let total = 0;
    const bound = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      total += chunk.length;
      callback(total > maxBytes ? new Error("Object exceeds download limit.") : null, chunk);
    } });
    await pipeline(result.Body as NodeJS.ReadableStream, bound, createWriteStream(file, { flags: "wx", mode: 0o600 }));
  }
  async text(key: string) {
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.options.bucket, Key: key }));
    if (!result.Body) throw new Error("History object is missing.");
    const chunks: Buffer[] = []; let total = 0;
    for await (const chunk of result.Body as AsyncIterable<Buffer>) {
      total += chunk.length;
      if (total > 64 * 1024 * 1024) throw new Error("History exceeds download limit.");
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  async remove(keys: string[]) {
    if (!keys.length) return;
    const result = await this.client.send(new DeleteObjectsCommand({ Bucket: this.options.bucket, Delete: { Objects: keys.map((Key) => ({ Key })) } }));
    if (result.Errors?.length) throw new Error("Object cleanup failed; retry deleting the session.");
  }
  async removeSession(id: string) {
    // Session IDs are generated/validated by the repository; the trailing slash prevents prefix collisions.
    let continuation: string | undefined;
    do {
      const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.options.bucket,
        Prefix: `sessions/${id}/`, ContinuationToken: continuation }));
      await this.remove((page.Contents ?? []).flatMap((object) => object.Key ? [object.Key] : []));
      continuation = page.NextContinuationToken;
    } while (continuation);
  }
  async inventorySession(id: string) {
    const objects: Array<{ key: string; bytes: number }> = [];
    let continuation: string | undefined;
    do {
      const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.options.bucket,
        Prefix: `sessions/${id}/`, ContinuationToken: continuation }));
      for (const object of page.Contents ?? []) if (object.Key && object.Size !== undefined) objects.push({ key: object.Key, bytes: object.Size });
      continuation = page.NextContinuationToken;
    } while (continuation);
    return objects;
  }
  close() { this.client.destroy(); }
}
