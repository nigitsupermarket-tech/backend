// backend/src/lib/r2.ts
//
// Cloudflare R2 (S3-compatible). Files never pass through this server: it
// hands the browser a short-lived presigned PUT URL and, later, a presigned
// GET URL to view/download. Needs on Vercel:
//   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
// and a CORS rule on the bucket allowing PUT/GET from the warehouse origin.
// Public menu pictures (restaurant) also need R2_PUBLIC_URL: the https address the bucket is served from
// (a custom domain such as https://media.nigittriple.com). Those files are public by design.
import { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";

let client: S3Client | null = null;

export const r2Configured = () =>
  !!(process.env.R2_ACCOUNT_ID && process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY && process.env.R2_BUCKET);

function getClient(): S3Client {
  if (!r2Configured()) throw new Error("File storage (R2) is not configured on the server");
  if (!client) {
    client = new S3Client({
      region: "auto",
      endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: process.env.R2_ACCESS_KEY_ID!, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY! },
    });
  }
  return client;
}

export const presignUpload = (key: string, contentType: string, size: number, ttlSec = 600) =>
  getSignedUrl(
    getClient(),
    // ContentLength is signed, so the browser can't upload a bigger file than it declared.
    new PutObjectCommand({ Bucket: process.env.R2_BUCKET!, Key: key, ContentType: contentType, ContentLength: size }),
    { expiresIn: ttlSec },
  );

export const presignDownload = (key: string, fileName: string, ttlSec = 300) =>
  getSignedUrl(
    getClient(),
    new GetObjectCommand({
      Bucket: process.env.R2_BUCKET!, Key: key,
      ResponseContentDisposition: `inline; filename="${fileName.replace(/[^A-Za-z0-9._ -]/g, "_")}"`,
    }),
    { expiresIn: ttlSec },
  );

export const deleteObject = (key: string) =>
  getClient().send(new DeleteObjectCommand({ Bucket: process.env.R2_BUCKET!, Key: key }));

/** Public base address of the bucket (no trailing slash), "" when not set. */
export const r2PublicBase = () => (process.env.R2_PUBLIC_URL || "").trim().replace(/\/+$/, "");
/** True when files can be stored AND shown to the public (menu pictures). */
export const r2PublicReady = () => r2Configured() && /^https:\/\//.test(r2PublicBase());
export const publicUrlFor = (key: string) => `${r2PublicBase()}/${key.split("/").map(encodeURIComponent).join("/")}`;

/** Store a file from the server itself (small public pictures). Big private files use presignUpload instead. */
export const putObject = (key: string, body: Buffer | Uint8Array, contentType: string, cacheControl = "public, max-age=31536000, immutable") =>
  getClient().send(new PutObjectCommand({ Bucket: process.env.R2_BUCKET!, Key: key, Body: body, ContentType: contentType, CacheControl: cacheControl }));
