import { createHmac, timingSafeEqual } from "node:crypto";
import { GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client, CreateBucketCommand } from "@aws-sdk/client-s3";
import type { AppConfig } from "../config/env.js";

export interface StoredMedia {
  storageKey: string;
  mimeType: string;
  bytes: number;
  sha256: string;
}

export class MediaStorageService {
  private readonly client: S3Client;
  private bucketReady: Promise<void> | null = null;
  private readonly memory = new Map<string, { bytes: Buffer; mimeType: string }>();

  constructor(private readonly config: Pick<AppConfig, "mediaStorageEndpoint" | "mediaStorageRegion" | "mediaStorageBucket" | "mediaStorageAccessKey" | "mediaStorageSecretKey" | "mediaStorageAutoCreateBucket" | "mediaPublicBaseUrl" | "mediaSigningSecret" | "mediaUrlTtlSeconds">) {
    this.client = new S3Client({
      endpoint: config.mediaStorageEndpoint,
      region: config.mediaStorageRegion,
      forcePathStyle: true,
      credentials: { accessKeyId: config.mediaStorageAccessKey, secretAccessKey: config.mediaStorageSecretKey }
    });
  }

  get publicBaseUrl(): string { return this.config.mediaPublicBaseUrl.replace(/\/+$/, ""); }
  get urlTtlSeconds(): number { return this.config.mediaUrlTtlSeconds; }

  async put(bytes: Buffer, mimeType: string, storageKey: string): Promise<StoredMedia> {
    if (this.config.mediaStorageEndpoint.startsWith("memory://")) {
      this.memory.set(storageKey, { bytes: Buffer.from(bytes), mimeType });
      const { createHash } = await import("node:crypto");
      return { storageKey, mimeType, bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
    }
    await this.ensureBucket();
    await this.client.send(new PutObjectCommand({ Bucket: this.config.mediaStorageBucket, Key: storageKey, Body: bytes, ContentType: mimeType }));
    const { createHash } = await import("node:crypto");
    return { storageKey, mimeType, bytes: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
  }

  async get(storageKey: string): Promise<{ body: ReadableStream<Uint8Array> | undefined; mimeType?: string; bytes?: number }> {
    if (this.config.mediaStorageEndpoint.startsWith("memory://")) {
      const item = this.memory.get(storageKey);
      return item ? { body: new Response(new Uint8Array(item.bytes)).body ?? undefined, mimeType: item.mimeType, bytes: item.bytes.byteLength } : { body: undefined };
    }
    await this.ensureBucket();
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.config.mediaStorageBucket, Key: storageKey }));
    return { body: result.Body?.transformToWebStream(), mimeType: result.ContentType, bytes: result.ContentLength };
  }

  signedUrl(artifactId: string, expiresAt = Math.floor(Date.now() / 1000) + this.config.mediaUrlTtlSeconds): string {
    const base = this.config.mediaPublicBaseUrl.replace(/\/+$/, "");
    const signature = this.sign(artifactId, expiresAt);
    return `${base}/media/${encodeURIComponent(artifactId)}?expires=${expiresAt}&signature=${signature}`;
  }

  verifySignature(artifactId: string, expires: number, signature: string): boolean {
    if (!Number.isSafeInteger(expires) || expires < Math.floor(Date.now() / 1000) || !signature) return false;
    const expected = this.sign(artifactId, expires);
    try { return timingSafeEqual(Buffer.from(expected), Buffer.from(signature)); } catch { return false; }
  }

  private sign(artifactId: string, expires: number): string {
    return createHmac("sha256", this.config.mediaSigningSecret).update(`${artifactId}:${expires}`).digest("hex");
  }

  private async ensureBucket(): Promise<void> {
    if (!this.config.mediaStorageAutoCreateBucket) return;
    if (!this.bucketReady) {
      this.bucketReady = this.client.send(new HeadBucketCommand({ Bucket: this.config.mediaStorageBucket })).then(() => undefined).catch(async () => {
        await this.client.send(new CreateBucketCommand({ Bucket: this.config.mediaStorageBucket }));
      });
    }
    await this.bucketReady;
  }
}
