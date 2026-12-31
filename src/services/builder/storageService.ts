import crypto from 'crypto';
import { Readable } from 'stream';
import sharp from 'sharp';
import { v2 as cloudinary } from 'cloudinary';
import { createError } from '../../middlewares/errorMiddleware';

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

export type ProductionStorageDriver = 'cloudinary' | 'catalog_local_ref';

const CLOUDINARY_FREE_MAX_BYTES = 9.8 * 1024 * 1024; // Cloudinary Free Plan hard cap is 10MB

function ensureCloudinaryConfigured() {
  if (
    !process.env.CLOUDINARY_CLOUD_NAME ||
    !process.env.CLOUDINARY_API_KEY ||
    !process.env.CLOUDINARY_API_SECRET
  ) {
    throw createError(500, 'Cloudinary credentials are not configured on the server.');
  }
}

export function uploadBufferToCloudinary(
  buffer: Buffer,
  folder: string,
  resourceType: 'image' | 'raw' = 'image',
  type: 'upload' | 'authenticated' = 'upload'
): Promise<{ secure_url: string; public_id: string }> {
  ensureCloudinaryConfigured();
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      { folder, resource_type: resourceType, type },
      (error, result) => {
        if (error || !result) return reject(error || new Error('Cloudinary upload failed'));
        resolve({ secure_url: result.secure_url, public_id: result.public_id });
      }
    );
    Readable.from(buffer).pipe(stream);
  });
}

/**
 * Generates lightweight WebP preview (max 1000px) and optional thumbnail (360px)
 * locally with Sharp, then uploads straight to Cloudinary (zero Cloudinary transformations).
 */
export async function storePreviewAsset(
  buffer: Buffer,
  folder: string,
  options: { maxWidth?: number; generateThumb?: boolean } = {}
): Promise<{
  previewUrl: string;
  previewPublicId: string;
  thumbnailUrl: string;
  thumbnailPublicId: string | null;
}> {
  const maxWidth = options.maxWidth ?? 1000;
  const previewBuffer = await sharp(buffer)
    .rotate()
    .resize({ width: maxWidth, height: maxWidth, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 82 })
    .toBuffer();

  let thumbBuffer: Buffer | null = null;
  if (options.generateThumb) {
    thumbBuffer = await sharp(buffer)
      .rotate()
      .resize({ width: 360, height: 360, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 75 })
      .toBuffer();
  }

  const previewRes = await uploadBufferToCloudinary(previewBuffer, folder, 'image', 'upload');
  let thumbnailUrl = previewRes.secure_url;
  let thumbnailPublicId: string | null = null;

  if (thumbBuffer) {
    const thumbRes = await uploadBufferToCloudinary(thumbBuffer, `${folder}/thumbs`, 'image', 'upload');
    thumbnailUrl = thumbRes.secure_url;
    thumbnailPublicId = thumbRes.public_id;
  }

  return {
    previewUrl: previewRes.secure_url,
    previewPublicId: previewRes.public_id,
    thumbnailUrl,
    thumbnailPublicId,
  };
}

/**
 * Uploads full-resolution production artwork directly to Cloudinary (authenticated resource).
 * Never writes files to the backend server filesystem.
 *
 * For files slightly over Cloudinary Free Plan's 10MB limit, tries lossless PNG compression
 * (keeping 100% original pixel dimensions). For catalog master files that still exceed 10MB,
 * returns `catalog_local_ref` when `allowLargeCatalogRef` is true so metadata + SHA-256 are kept.
 */
export async function storeProductionAsset(
  buffer: Buffer,
  _originalFilename: string,
  mimeType: string,
  subfolder: string,
  options: { allowLargeCatalogRef?: boolean } = {}
): Promise<{
  driver: ProductionStorageDriver;
  storageKey: string | null;
  sha256: string;
}> {
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  let uploadBuffer = buffer;

  if (uploadBuffer.byteLength > CLOUDINARY_FREE_MAX_BYTES && mimeType === 'image/png') {
    const losslessOptimized = await sharp(buffer)
      .png({ compressionLevel: 9, adaptiveFiltering: true })
      .toBuffer();
    if (losslessOptimized.byteLength < uploadBuffer.byteLength) {
      uploadBuffer = losslessOptimized;
    }
  }

  if (uploadBuffer.byteLength > CLOUDINARY_FREE_MAX_BYTES) {
    if (options.allowLargeCatalogRef) {
      // Catalog master PNG (>10MB) is kept in the studio master folder; preview lives on Cloudinary
      return {
        driver: 'catalog_local_ref',
        storageKey: null,
        sha256,
      };
    }
    throw createError(
      413,
      'File exceeds Cloudinary 10 MB upload limit even after lossless optimization. Please upload a file under 10 MB.'
    );
  }

  const safeSubfolder = subfolder.replace(/[^a-zA-Z0-9/_-]/g, '_');
  const res = await uploadBufferToCloudinary(
    uploadBuffer,
    `crazzzy/builder/production/${safeSubfolder}`,
    'raw',
    'authenticated'
  );

  return {
    driver: 'cloudinary',
    storageKey: res.public_id,
    sha256,
  };
}

/**
 * Generates a short-lived signed Cloudinary download URL for admin order fulfillment.
 */
export async function readProductionAsset(
  driver: string,
  storageKey: string | null
): Promise<{ redirectUrl: string }> {
  ensureCloudinaryConfigured();
  if (driver !== 'cloudinary' || !storageKey) {
    throw createError(404, 'Production asset is not stored on Cloudinary (check studio master filename on order snapshot).');
  }

  const url = cloudinary.utils.private_download_url(storageKey, '', {
    resource_type: 'raw',
    type: 'authenticated',
    expires_at: Math.floor(Date.now() / 1000) + 300,
  });

  return { redirectUrl: url };
}

/**
 * Deletes an asset cleanly from Cloudinary (handles already-deleted assets gracefully).
 */
export async function deleteCloudinaryAsset(
  publicId: string | null | undefined,
  resourceType: 'image' | 'raw' = 'image',
  type: 'upload' | 'authenticated' = 'upload'
): Promise<boolean> {
  if (!publicId) return false;
  ensureCloudinaryConfigured();
  const res = await cloudinary.uploader.destroy(publicId, {
    resource_type: resourceType,
    type,
    invalidate: true,
  });
  return res?.result === 'ok' || res?.result === 'not found';
}
