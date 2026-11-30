import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  DeleteObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import CryptoJS from "crypto-js";

const SIGNED_URL_TTL_SECONDS = 3600;

export class S3Service {
  private bucketName: string;
  private client?: S3Client;

  constructor(bucketName: string) {
    this.bucketName = bucketName;
  }

  /**
   * Built lazily: on Cloudflare Workers the environment is only guaranteed to
   * be populated at request time, and building the config at module scope
   * would break `next build` when the R2 vars are not present.
   */
  private get s3(): S3Client {
    if (!this.bucketName) {
      throw new Error(
        "CLOUDFLARE_R2_BUCKET_NAME environment variable is required",
      );
    }

    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    if (!accountId) {
      throw new Error("CLOUDFLARE_ACCOUNT_ID environment variable is required");
    }

    if (
      !process.env.CLOUDFLARE_R2_ACCESS_KEY_ID ||
      !process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY
    ) {
      throw new Error(
        "CLOUDFLARE_R2_ACCESS_KEY_ID and CLOUDFLARE_R2_SECRET_ACCESS_KEY environment variables are required",
      );
    }

    this.client ??= new S3Client({
      region: "auto", // Cloudflare R2 uses "auto" region
      endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: process.env.CLOUDFLARE_R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY,
      },
      forcePathStyle: true, // Required for R2
    });

    return this.client;
  }

  private generateUniqueId(): string {
    return CryptoJS.lib.WordArray.random(35).toString(CryptoJS.enc.Hex);
  }

  async generatePresignedUrl(originalFilename: string, contentType: string) {
    if (!originalFilename || !contentType) {
      throw new Error("Filename and content type are required");
    }

    const uniqueId = this.generateUniqueId();
    const fileKey = `uploads/${uniqueId}`;

    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: fileKey,
      ContentType: contentType,
      ContentDisposition: `attachment; filename="${originalFilename}"`,
      Metadata: {
        "original-filename": originalFilename,
        "original-name": originalFilename,
      },
    });

    try {
      const signedUrl = await getSignedUrl(this.s3, command, {
        expiresIn: SIGNED_URL_TTL_SECONDS,
      });
      // Use Cloudflare R2 public URL format
      const publicUrl = `https://pub-${this.bucketName}.r2.dev/${fileKey}`;

      return {
        uploadUrl: signedUrl,
        fileKey: uniqueId,
        filePath: fileKey,
        publicUrl: publicUrl,
      };
    } catch (error) {
      console.error("Error generating presigned URL:", error);
      throw error;
    }
  }

  async getObject(key: string) {
    return this.s3.send(
      new GetObjectCommand({ Bucket: this.bucketName, Key: key }),
    );
  }

  async uploadFile(
    key: string,
    body: Buffer | Uint8Array,
    contentType: string,
  ) {
    try {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucketName,
          Key: key,
          Body: body,
          ContentType: contentType,
        }),
      );
    } catch (error) {
      console.error("Error uploading file to S3:", error);
      throw error;
    }
  }

  async deleteFile(key: string) {
    try {
      await this.s3.send(
        new DeleteObjectCommand({ Bucket: this.bucketName, Key: key }),
      );
    } catch (error) {
      console.error("Error deleting file from S3:", error);
      throw error;
    }
  }
}

export const s3Service = new S3Service(
  process.env.CLOUDFLARE_R2_BUCKET_NAME ?? "",
);
