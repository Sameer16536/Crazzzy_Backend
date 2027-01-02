import sharp from 'sharp';
import { createError } from '../../middlewares/errorMiddleware';

export interface PrintAreaConstraint {
  maxWidthInches: number;
  maxHeightInches: number;
  preferredWidthInches?: number | null;
  preferredHeightInches?: number | null;
}

export interface AnalyzedUploadResult {
  mimeType: 'image/png' | 'image/jpeg';
  widthPx: number;
  heightPx: number;
  dpiX: number;
  dpiY: number;
  aspectRatio: number;
  hasTransparency: boolean;
  hasWhiteBackground: boolean;
  excessivePadding: boolean;
  dominantTone: 'LIGHT' | 'DARK' | 'MIXED';
  recommendedPhysicalWidthInches: number;
  recommendedPhysicalHeightInches: number;
  effectiveDpiAtRecommendedSize: number;
  warnings: { code: string; message: string; severity: 'info' | 'warning' }[];
}

/**
 * Inspects file magic bytes instead of trusting extension or Content-Type header.
 */
export function detectImageSignature(buffer: Buffer): 'image/png' | 'image/jpeg' | null {
  if (buffer.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  const isPng =
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a;
  if (isPng) return 'image/png';

  // JPEG: FF D8 FF
  const isJpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  if (isJpeg) return 'image/jpeg';

  return null;
}

/**
 * Computes proportional fit inside physical print zone dimensions without distortion.
 */
export function fitArtworkToPrintZone(
  pixelWidth: number,
  pixelHeight: number,
  zone: PrintAreaConstraint
): { widthInches: number; heightInches: number; effectiveDpi: number } {
  const aspect = pixelWidth / pixelHeight;
  const maxW = zone.maxWidthInches;
  const maxH = zone.maxHeightInches;

  let widthInches = maxW;
  let heightInches = widthInches / aspect;

  if (heightInches > maxH) {
    heightInches = maxH;
    widthInches = heightInches * aspect;
  }

  const effectiveDpi = Math.round(Math.min(pixelWidth / widthInches, pixelHeight / heightInches));

  return {
    widthInches: Number(widthInches.toFixed(2)),
    heightInches: Number(heightInches.toFixed(2)),
    effectiveDpi,
  };
}

/**
 * Validates image integrity, dimensions, transparency, background, padding, and DPI.
 */
export async function validateAndAnalyzeCustomUpload(
  buffer: Buffer,
  rules: {
    allowedUploadMimes: string[];
    maxUploadSizeMb: number;
    minDpiWarning: number;
    minDpiBlock: number;
    maxPixelWidth: number;
    maxPixelHeight: number;
  },
  zone: PrintAreaConstraint,
  garmentHexColor?: string
): Promise<AnalyzedUploadResult> {
  const maxBytes = rules.maxUploadSizeMb * 1024 * 1024;
  if (buffer.byteLength > maxBytes) {
    throw createError(413, `File exceeds maximum allowed size of ${rules.maxUploadSizeMb} MB.`);
  }

  const detectedMime = detectImageSignature(buffer);
  if (!detectedMime) {
    throw createError(400, 'Unsupported or invalid image file. Only genuine PNG or JPG files are allowed.');
  }
  if (!rules.allowedUploadMimes.includes(detectedMime)) {
    throw createError(400, `File format ${detectedMime} is currently disabled by store rules.`);
  }

  let metadata: sharp.Metadata;
  let stats: sharp.Stats;
  try {
    const img = sharp(buffer, { limitInputPixels: rules.maxPixelWidth * rules.maxPixelHeight * 2 });
    metadata = await img.metadata();
    // Force full decode of a downscaled copy to detect truncated/corrupt streams
    await img.clone().resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true }).raw().toBuffer();
    stats = await img.clone().stats();
  } catch (err: any) {
    throw createError(400, 'Uploaded image appears corrupted or unreadable. Please export a fresh PNG/JPG.');
  }

  const widthPx = metadata.width || 0;
  const heightPx = metadata.height || 0;

  if (widthPx < 100 || heightPx < 100) {
    throw createError(400, `Image resolution (${widthPx}x${heightPx}px) is too small for apparel printing (min 100x100px).`);
  }
  if (widthPx > rules.maxPixelWidth || heightPx > rules.maxPixelHeight) {
    throw createError(
      400,
      `Image dimensions (${widthPx}x${heightPx}px) exceed maximum allowed (${rules.maxPixelWidth}x${rules.maxPixelHeight}px).`
    );
  }

  const dpiX = metadata.density || 150;
  const dpiY = metadata.density || 150;
  const hasAlpha = Boolean(metadata.hasAlpha);

  // Detect opaque white background, excessive padding, and opaque-pixel dominant tone
  let hasWhiteBackground = false;
  let excessivePadding = false;
  let dominantTone: 'LIGHT' | 'DARK' | 'MIXED' = 'MIXED';
  try {
    const sample = await sharp(buffer)
      .resize({ width: 128, height: 128, fit: 'inside', withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const data = sample.data;
    const w = sample.info.width;
    const h = sample.info.height;
    let borderPixels = 0;
    let whiteOpaqueBorder = 0;
    let transparentPixels = 0;
    let opaqueLumSum = 0;
    let opaqueCount = 0;
    const totalPixels = w * h;

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];
        const a = data[idx + 3];
        if (a < 15) {
          transparentPixels++;
        } else {
          opaqueLumSum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
          opaqueCount++;
        }
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) {
          borderPixels++;
          if (a > 240 && r > 242 && g > 242 && b > 242) {
            whiteOpaqueBorder++;
          }
        }
      }
    }

    const rMean = stats.channels[0]?.mean ?? 128;
    const gMean = stats.channels[1]?.mean ?? 128;
    const bMean = stats.channels[2]?.mean ?? 128;
    const lum = opaqueCount > 0 ? opaqueLumSum / opaqueCount : 0.2126 * rMean + 0.7152 * gMean + 0.0722 * bMean;
    dominantTone = lum > 195 ? 'LIGHT' : lum < 65 ? 'DARK' : 'MIXED';

    hasWhiteBackground = borderPixels > 0 && whiteOpaqueBorder / borderPixels > 0.75;
    excessivePadding = hasAlpha && totalPixels > 0 && transparentPixels / totalPixels > 0.72;
  } catch {
    // Non-fatal heuristic
  }

  const fit = fitArtworkToPrintZone(widthPx, heightPx, zone);
  const warnings: AnalyzedUploadResult['warnings'] = [];

  if (fit.effectiveDpi < rules.minDpiBlock) {
    throw createError(
      400,
      `Effective print resolution (${fit.effectiveDpi} DPI at ${fit.widthInches}x${fit.heightInches} in) is below the minimum ${rules.minDpiBlock} DPI required. Please upload a higher resolution file.`
    );
  }

  if (fit.effectiveDpi < rules.minDpiWarning) {
    warnings.push({
      code: 'LOW_DPI',
      severity: 'warning',
      message: `Effective print resolution is ~${fit.effectiveDpi} DPI (recommended ${rules.minDpiWarning}+ DPI). Scaling down on the shirt improves sharpness.`,
    });
  }

  if (hasWhiteBackground) {
    warnings.push({
      code: 'WHITE_BACKGROUND',
      severity: 'warning',
      message: 'This artwork appears to have a solid white background. For best results on colored T-shirts, upload a transparent PNG.',
    });
  }

  if (excessivePadding) {
    warnings.push({
      code: 'EXCESSIVE_PADDING',
      severity: 'info',
      message: 'Your PNG has large transparent margins around the graphic. Cropping empty edges gives a larger print.',
    });
  }

  if (garmentHexColor && isLightColor(garmentHexColor) && dominantTone === 'LIGHT') {
    warnings.push({
      code: 'LOW_CONTRAST_LIGHT',
      severity: 'warning',
      message: 'Light-toned artwork on a light T-shirt may have low contrast in print.',
    });
  } else if (garmentHexColor && !isLightColor(garmentHexColor) && dominantTone === 'DARK') {
    warnings.push({
      code: 'LOW_CONTRAST_DARK',
      severity: 'warning',
      message: 'Dark-toned artwork on a dark T-shirt may have low contrast in print.',
    });
  }

  return {
    mimeType: detectedMime,
    widthPx,
    heightPx,
    dpiX,
    dpiY,
    aspectRatio: Number((widthPx / heightPx).toFixed(4)),
    hasTransparency: hasAlpha,
    hasWhiteBackground,
    excessivePadding,
    dominantTone,
    recommendedPhysicalWidthInches: fit.widthInches,
    recommendedPhysicalHeightInches: fit.heightInches,
    effectiveDpiAtRecommendedSize: fit.effectiveDpi,
    warnings,
  };
}

function isLightColor(hex: string): boolean {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return false;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum > 180;
}

/**
 * Applies gentle edge-preserving unsharp mask via Sharp while preserving alpha transparency
 * for uploaded PNG/JPG customer artwork so lower-DPI or soft graphics print crisper.
 */
export async function sharpenUploadedArtwork(
  buffer: Buffer,
  mimeType: 'image/png' | 'image/jpeg'
): Promise<Buffer> {
  const pipeline = sharp(buffer).sharpen({ sigma: 1.05, m1: 0.75, m2: 1.5 });
  if (mimeType === 'image/jpeg') {
    return pipeline.jpeg({ quality: 95, mozjpeg: true }).toBuffer();
  }
  return pipeline.png({ compressionLevel: 8 }).toBuffer();
}
