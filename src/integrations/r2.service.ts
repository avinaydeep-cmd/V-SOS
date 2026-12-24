import crypto from 'crypto';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../config/env';
import { AppError } from '../common/errors';

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'application/pdf',
]);

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // 5 MB

const ALLOWED_FOLDERS = new Set([
  'profiles',
  'vehicles',
  'garages',
  'showrooms',
  'mechanics',
  'service-evidence',
  'complaints',
  'marketplace',
  'invoices',
]);

let r2Client: S3Client | null = null;

function getR2Client(): S3Client {
  if (!env.R2_ACCESS_KEY || !env.R2_SECRET_KEY || !env.R2_ENDPOINT || !env.R2_BUCKET_NAME) {
    throw new AppError(503, 'R2_UNCONFIGURED', 'Cloudflare R2 storage is not configured.');
  }
  if (!r2Client) {
    r2Client = new S3Client({
      region: 'auto',
      endpoint: env.R2_ENDPOINT,
      credentials: {
        accessKeyId: env.R2_ACCESS_KEY,
        secretAccessKey: env.R2_SECRET_KEY,
      },
    });
  }
  return r2Client;
}

export async function createPresignedUploadUrl(params: {
  folder: string;
  mimeType: string;
  sizeBytes: number;
  ownerId: string;
}) {
  if (!ALLOWED_FOLDERS.has(params.folder)) {
    throw new AppError(400, 'INVALID_UPLOAD_FOLDER', 'Unsupported upload category.');
  }
  if (!ALLOWED_MIME_TYPES.has(params.mimeType)) {
    throw new AppError(400, 'INVALID_MIME_TYPE', 'Only JPEG, PNG, WebP, and PDF files are permitted.');
  }
  if (params.sizeBytes <= 0 || params.sizeBytes > MAX_UPLOAD_BYTES) {
    throw new AppError(400, 'FILE_TOO_LARGE', 'File size must be between 1 byte and 5 MB.');
  }

  const ext = params.mimeType === 'application/pdf' ? 'pdf' : params.mimeType.split('/')[1].replace('jpeg', 'jpg');
  const objectKey = `bikesos/${params.folder}/${params.ownerId}/${crypto.randomUUID()}.${ext}`;

  const client = getR2Client();
  const command = new PutObjectCommand({
    Bucket: env.R2_BUCKET_NAME,
    Key: objectKey,
    ContentType: params.mimeType,
    ContentLength: params.sizeBytes,
  });

  const uploadUrl = await getSignedUrl(client, command, { expiresIn: 300 });
  return {
    uploadUrl,
    objectKey,
    bucket: env.R2_BUCKET_NAME,
    expiresInSeconds: 300,
  };
}

export async function createPresignedReadUrl(objectKey: string, expiresInSeconds = 900): Promise<string> {
  if (!objectKey.startsWith('bikesos/')) {
    throw new AppError(403, 'FORBIDDEN_OBJECT_KEY', 'Access denied outside isolated BIKE SOS bucket prefix.');
  }
  const client = getR2Client();
  const command = new GetObjectCommand({
    Bucket: env.R2_BUCKET_NAME,
    Key: objectKey,
  });
  return getSignedUrl(client, command, { expiresIn: expiresInSeconds });
}

export async function deleteOwnedMarketplaceUpload(objectKey: string, ownerId: string): Promise<void> {
  const ownedObjectPattern = new RegExp(
    `^bikesos/marketplace/${ownerId}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(jpg|png|webp)$`,
    'i'
  );
  if (!ownedObjectPattern.test(objectKey)) {
    throw new AppError(403, 'FORBIDDEN_OBJECT_KEY', 'You can only remove your own marketplace uploads.');
  }
  await getR2Client().send(
    new DeleteObjectCommand({
      Bucket: env.R2_BUCKET_NAME,
      Key: objectKey,
    })
  );
}
