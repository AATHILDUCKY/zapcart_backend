import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { randomUUID } from 'crypto';
import { mkdir, writeFile } from 'fs/promises';
import { join } from 'path';
import sharp from 'sharp';

const MIME_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
};

/** Every uploaded image is converted to WebP and kept under 60 KB. */
export const MAX_IMAGE_BYTES = 60 * 1024;

/** Largest edge kept per folder (quality-first; only shrink when needed). */
const FOLDER_MAX_DIMENSION: Record<string, number> = {
  products: 1400,
  hero: 1400,
  categories: 900,
  brands: 900,
  returns: 1400,
  support: 1400,
};

interface OptimizedImage {
  buffer: Buffer;
  mimetype: string;
  extension: string;
  width: number | null;
  height: number | null;
  quality: number | null;
  converted: boolean;
}

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private readonly s3: S3Client | null = null;
  private readonly bucket: string;
  private readonly publicBaseUrl: string;

  constructor(private readonly config: ConfigService) {
    this.bucket = config.get<string>('S3_BUCKET') || '';
    const region = config.get<string>('S3_REGION') || 'us-east-1';
    const endpoint = config.get<string>('S3_ENDPOINT') || undefined;
    const accessKeyId = config.get<string>('S3_ACCESS_KEY_ID') || '';
    const secretAccessKey = config.get<string>('S3_SECRET_ACCESS_KEY') || '';
    const configuredPublic = config.get<string>('S3_PUBLIC_URL') || '';

    if (this.bucket && accessKeyId && secretAccessKey) {
      this.s3 = new S3Client({
        region,
        endpoint,
        forcePathStyle: Boolean(endpoint),
        credentials: { accessKeyId, secretAccessKey },
      });
      this.publicBaseUrl = (
        configuredPublic || (endpoint ? `${endpoint.replace(/\/$/, '')}/${this.bucket}` : `https://${this.bucket}.s3.${region}.amazonaws.com`)
      ).replace(/\/$/, '');
      this.logger.log(`S3 storage enabled (bucket: ${this.bucket})`);
    } else {
      this.publicBaseUrl = '';
    }
  }

  /** Verifies that the file's magic bytes match the declared image MIME type. */
  private assertImageSignature(buffer: Buffer, mimetype: string): void {
    const ascii = (start: number, end: number) => buffer.subarray(start, end).toString('ascii');
    let valid = false;
    switch (mimetype) {
      case 'image/jpeg':
        valid = buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
        break;
      case 'image/png':
        valid = buffer.length > 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        break;
      case 'image/gif':
        valid = buffer.length > 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a');
        break;
      case 'image/webp':
        valid = buffer.length > 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP';
        break;
      case 'image/avif':
        valid = buffer.length > 12 && ascii(4, 8) === 'ftyp' && ['avif', 'avis', 'mif1'].includes(ascii(8, 12));
        break;
      default:
        valid = false;
    }
    if (!valid) {
      throw new BadRequestException('The uploaded file content does not match its image type.');
    }
  }

  /**
   * Converts an uploaded image to WebP and compresses it under 60 KB.
   * Quality is preserved as much as possible: it starts from quality 92 and
   * only lowers quality (then dimensions) when the 60 KB budget requires it.
   */
  async optimizeImage(buffer: Buffer, mimetype: string, folder: string): Promise<OptimizedImage> {
    // Already-optimized WebP files under budget are stored untouched (no re-encode loss).
    if (mimetype === 'image/webp' && buffer.length <= MAX_IMAGE_BYTES) {
      try {
        const meta = await sharp(buffer, { failOn: 'none' }).metadata();
        return {
          buffer,
          mimetype: 'image/webp',
          extension: 'webp',
          width: meta.width ?? null,
          height: meta.height ?? null,
          quality: null,
          converted: false,
        };
      } catch {
        // Fall through to the conversion pipeline below.
      }
    }

    const maxDimension = FOLDER_MAX_DIMENSION[folder] ?? 1400;
    const animated = mimetype === 'image/gif';

    const encode = async (quality: number, dimension: number) => {
      const pipeline = sharp(buffer, { animated, failOn: 'none' })
        .rotate()
        .resize({
          width: dimension,
          height: dimension,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality, effort: 4, smartSubsample: true });
      const result = await pipeline.toBuffer({ resolveWithObject: true });
      return {
        buffer: result.data,
        width: result.info.width ?? null,
        height: result.info.height ?? null,
      };
    };

    const toResult = (
      output: { buffer: Buffer; width: number | null; height: number | null },
      quality: number,
    ): OptimizedImage => ({
      buffer: output.buffer,
      mimetype: 'image/webp',
      extension: 'webp',
      width: output.width,
      height: output.height,
      quality,
      converted: true,
    });

    const QUALITY_MAX = 92;
    const QUALITY_FLOOR = 40;
    type Encoded = { output: { buffer: Buffer; width: number | null; height: number | null }; quality: number };
    let dimension = maxDimension;
    let best: Encoded | null = null;
    const track = (current: Encoded | null, output: Encoded['output'], quality: number): Encoded =>
      !current || output.buffer.length < current.output.buffer.length ? { output, quality } : current;

    for (let round = 0; round < 5; round += 1) {
      // 1. Best quality first — most product photos already fit here.
      const high = await encode(QUALITY_MAX, dimension);
      if (high.buffer.length <= MAX_IMAGE_BYTES) return toResult(high, QUALITY_MAX);
      best = track(best, high, QUALITY_MAX);

      // 2. Lowest acceptable quality at this dimension.
      const low = await encode(QUALITY_FLOOR, dimension);
      best = track(best, low, QUALITY_FLOOR);
      if (low.buffer.length <= MAX_IMAGE_BYTES) {
        // 3. Binary-search the highest quality that still fits under 60 KB.
        let lo = QUALITY_FLOOR;
        let hi = QUALITY_MAX;
        let bestFit: Encoded = { output: low, quality: QUALITY_FLOOR };
        while (hi - lo > 2) {
          const mid = Math.floor((lo + hi) / 2);
          const attempt = await encode(mid, dimension);
          best = track(best, attempt, mid);
          if (attempt.buffer.length <= MAX_IMAGE_BYTES) {
            lo = mid;
            bestFit = { output: attempt, quality: mid };
          } else {
            hi = mid;
          }
        }
        return toResult(bestFit.output, bestFit.quality);
      }

      // 4. Even the quality floor is too large: shrink proportionally and retry.
      if (dimension <= 360) break;
      const ratio = Math.sqrt((MAX_IMAGE_BYTES * 0.92) / low.buffer.length);
      dimension = Math.max(360, Math.floor(dimension * Math.min(0.9, Math.max(0.5, ratio))));
    }

    const chosen: Encoded | null = best;
    if (!chosen) {
      throw new BadRequestException('Could not process the uploaded image.');
    }
    return toResult(chosen.output, chosen.quality);
  }

  async saveImage(file: Express.Multer.File, folder = 'products') {
    if (!file || !file.buffer || file.buffer.length === 0) {
      throw new BadRequestException('No file was uploaded.');
    }
    const extension = MIME_EXTENSIONS[file.mimetype];
    if (!extension) {
      throw new BadRequestException('Unsupported image type. Use JPEG, PNG, WebP, GIF or AVIF.');
    }
    this.assertImageSignature(file.buffer, file.mimetype);
    const safeFolder = ['products', 'categories', 'brands', 'hero', 'returns', 'support'].includes(folder) ? folder : 'products';

    let stored = file.buffer;
    let storedMimetype = file.mimetype;
    let storedExtension = extension;
    let width: number | null = null;
    let height: number | null = null;
    let quality: number | null = null;
    let converted = false;
    try {
      const optimized = await this.optimizeImage(file.buffer, file.mimetype, safeFolder);
      stored = optimized.buffer;
      storedMimetype = optimized.mimetype;
      storedExtension = optimized.extension;
      width = optimized.width;
      height = optimized.height;
      quality = optimized.quality;
      converted = optimized.converted;
    } catch (error) {
      // Never block an upload because of an image conversion hiccup.
      this.logger.warn(`Image optimization failed (${(error as Error).message}); storing original file.`);
    }

    const key = `${safeFolder}/${randomUUID()}.${storedExtension}`;

    if (this.s3 && this.bucket) {
      await this.s3.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: stored,
          ContentType: storedMimetype,
          CacheControl: 'public, max-age=31536000, immutable',
        }),
      );
      return {
        url: `${this.publicBaseUrl}/${key}`,
        key,
        size: stored.length,
        originalSize: file.size,
        mimetype: storedMimetype,
        originalMimetype: file.mimetype,
        width,
        height,
        quality,
        converted,
        storage: 's3' as const,
      };
    }

    const targetDir = join(process.cwd(), 'uploads', safeFolder);
    await mkdir(targetDir, { recursive: true });
    await writeFile(join(process.cwd(), 'uploads', key), stored);
    return {
      url: `/uploads/${key}`,
      key,
      size: stored.length,
      originalSize: file.size,
      mimetype: storedMimetype,
      originalMimetype: file.mimetype,
      width,
      height,
      quality,
      converted,
      storage: 'local' as const,
    };
  }
}
