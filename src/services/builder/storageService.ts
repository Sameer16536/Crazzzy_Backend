import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import sharp from 'sharp';
import { v2 as cloudinary } from 'cloudinary';

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

export type ProductionStorageDriver = 'local' | 'hetzner' | 'cloudinary';

const DEFAULT_LOCAL_DIR = path.resolve(
  process.env.PRODUCTION_STORAGE_DIR || path.join(process.cwd(), 'storage', 'production')
);

function getSigningSecret(): string {
  return process.env.PRODUCTION_STORAGE_SECRET || process.env.JWT_SECRET || 'crazzzy-storage-dev-secret';
}

export function getProductionDriver(): ProductionStorageDriver {
  const configured = (process.env.PRODUCTION_STORAGE_DRIVER || '').toLowerCase();
  if (configured === 'hetzner' && process.env.HETZNER_STORAGE_UPLOAD_URL) return 'hetzner';
  if (configured === 'cloudinary') return 'cloudinary';
  return 'local';
}

function hasCloudinaryConfig(): boolean {
  return Boolean(
    process.env.CLOUDINARY_CLOUD_NAME &&
      process.env.CLOUDINARY_API_KEY &&
      process.env.CLOUDINARY_API_SECRET
  );
}

export function uploadBufferToCloudinary(
  buffer: Buffer,
  folder: string,
  resourceType: 'image' | 'raw' = 'image',
  type: 'upload' | 'authenticated' = 'upload'
): Promise<{ secure_url: string; public_id: string }> {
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
 * and uploads to Cloudinary Free Plan (zero Cloudinary transformations).
 * Falls back to local /public/builder-previews when Cloudinary env vars are absent.
 */
export async function storePreviewAsset(
  buffer: Buffer,
  folder: string,
  options: { maxWidth?: number; generateThumb?: boolean } = {}
): Promise<{
  previewUrl: string;
  previewPublicId: string | null;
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

  if (hasCloudinaryConfig()) {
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

  // Local fallback for offline/dev testing
  const publicDir = path.join(process.cwd(), 'public', 'builder-previews', folder.replace(/[^a-zA-Z0-9/_-]/g, '_'));
  fs.mkdirSync(publicDir, { recursive: true });
  const id = crypto.randomUUID();
  const previewFilename = `${id}.webp`;
  fs.writeFileSync(path.join(publicDir, previewFilename), previewBuffer);
  const previewUrl = `/public/builder-previews/${folder.replace(/[^a-zA-Z0-9/_-]/g, '_')}/${previewFilename}`;

  let thumbnailUrl = previewUrl;
  if (thumbBuffer) {
    const thumbFilename = `${id}-thumb.webp`;
    fs.writeFileSync(path.join(publicDir, thumbFilename), thumbBuffer);
    thumbnailUrl = `/public/builder-previews/${folder.replace(/[^a-zA-Z0-9/_-]/g, '_')}/${thumbFilename}`;
  }

  return {
    previewUrl,
    previewPublicId: null,
    thumbnailUrl,
    thumbnailPublicId: null,
  };
}

/**
 * Stores original untouched production-quality artwork using the configured driver.
 * Never compresses or downgrades the original file.
 */
export async function storeProductionAsset(
  buffer: Buffer,
  originalFilename: string,
  mimeType: string,
  subfolder: string
): Promise<{
  driver: ProductionStorageDriver;
  storageKey: string;
  sha256: string;
}> {
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
  const ext = path.extname(originalFilename || '').toLowerCase() || (mimeType === 'image/png' ? '.png' : '.jpg');
  const safeSubfolder = subfolder.replace(/[^a-zA-Z0-9/_-]/g, '_');
  const storageKey = `${safeSubfolder}/${sha256.slice(0, 16)}-${crypto.randomUUID()}${ext}`;
  const driver = getProductionDriver();

  if (driver === 'hetzner' && process.env.HETZNER_STORAGE_UPLOAD_URL) {
    const response = await fetch(process.env.HETZNER_STORAGE_UPLOAD_URL, {
      method: 'POST',
      headers: {
        'Content-Type': mimeType,
        'X-Storage-Key': storageKey,
        'X-Storage-Secret': getSigningSecret(),
      },
      body: new Uint8Array(buffer),
    });
    if (!response.ok) {
      throw new Error(`Hetzner production storage upload failed (${response.status})`);
    }
    return { driver: 'hetzner', storageKey, sha256 };
  }

  if (driver === 'cloudinary' && hasCloudinaryConfig() && buffer.byteLength <= 9.5 * 1024 * 1024) {
    const res = await uploadBufferToCloudinary(buffer, `crazzzy/production/${safeSubfolder}`, 'raw', 'authenticated');
    return { driver: 'cloudinary', storageKey: res.public_id, sha256 };
  }

  // Default: local persistent volume (on Hetzner or local dev)
  const targetPath = path.join(DEFAULT_LOCAL_DIR, storageKey);
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  fs.writeFileSync(targetPath, buffer);
  return { driver: 'local', storageKey, sha256 };
}

export async function readProductionAsset(
  driver: string,
  storageKey: string
): Promise<{ buffer?: Buffer; redirectUrl?: string }> {
  if (driver === 'hetzner' && process.env.HETZNER_STORAGE_DOWNLOAD_URL) {
    const token = signProductionKey(storageKey, 300);
    const url = `${process.env.HETZNER_STORAGE_DOWNLOAD_URL}?key=${encodeURIComponent(storageKey)}&token=${encodeURIComponent(token)}`;
    return { redirectUrl: url };
  }

  if (driver === 'cloudinary') {
    const url = cloudinary.utils.private_download_url(storageKey, '', {
      resource_type: 'raw',
      type: 'authenticated',
      expires_at: Math.floor(Date.now() / 1000) + 300,
    });
    return { redirectUrl: url };
  }

  // Prevent path traversal
  const resolved = path.resolve(DEFAULT_LOCAL_DIR, storageKey);
  if (!resolved.startsWith(DEFAULT_LOCAL_DIR)) {
    throw new Error('Invalid storage key');
  }
  if (!fs.existsSync(resolved)) {
    throw new Error('Production asset not found on disk');
  }
  return { buffer: fs.readFileSync(resolved) };
}

export function signProductionKey(storageKey: string, ttlSeconds = 900): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = `${storageKey}|${exp}`;
  const sig = crypto.createHmac('sha256', getSigningSecret()).update(payload).digest('hex');
  return `${exp}.${sig}`;
}

export function verifyProductionKey(storageKey: string, token: string): boolean {
  const [expStr, sig] = (token || '').split('.');
  const exp = parseInt(expStr || '0', 10);
  if (!exp || !sig || Math.floor(Date.now() / 1000) > exp) return false;
  const expected = crypto.createHmac('sha256', getSigningSecret()).update(`${storageKey}|${exp}`).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(sig);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
