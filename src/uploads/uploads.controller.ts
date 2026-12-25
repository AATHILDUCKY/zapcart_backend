import {
  BadRequestException,
  Controller,
  CanActivate,
  ExecutionContext,
  Injectable,
  UseGuards,
  Post,
  Query,
  Req,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { memoryStorage } from 'multer';
import { AuditService, requestMeta } from '../audit/audit.service';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { AuthUser } from '../common/interfaces/auth-user.interface';
import { StorageService } from './storage.service';

const ALLOWED_MIME = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'];

@Injectable()
export class UploadAccessGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<{ user: AuthUser; query?: Record<string, string> }>();
    const { user } = request;
    const folder = String(request.query?.folder || '').toLowerCase();
    // Any signed-in member may upload return-evidence, support photos and bank transfer slips (type/size validated by FileInterceptor).
    if (folder === 'returns' || folder === 'support' || folder === 'payments' || folder === 'payment-proofs') {
      return Boolean(user?.id);
    }
    const capabilities = new Set<Role>([user.role, ...(user.capabilities ?? [])]);
    if (capabilities.has(Role.PRODUCT_MANAGER) && (folder === 'products' || folder === 'brands')) return true;
    if ([Role.ADMIN, Role.STAFF, Role.SELLER].some((role) => capabilities.has(role))) return true;
    return Boolean(await this.prisma.shop.findFirst({ where: { ownerId: user.id, status: 'ACTIVE' }, select: { id: true } }));
  }
}

@Controller('uploads')
@UseGuards(UploadAccessGuard)
export class UploadsController {
  constructor(
    private readonly storage: StorageService,
    private readonly audit: AuditService,
  ) {}

  @Post()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      // Large phone/gallery photos are accepted and converted to a <60 KB WebP.
      limits: { fileSize: 20 * 1024 * 1024, files: 1 },
      fileFilter: (_req, file, callback) => {
        if (!ALLOWED_MIME.includes(file.mimetype)) {
          callback(new BadRequestException('Unsupported image type. Use JPEG, PNG, WebP, GIF or AVIF.'), false);
          return;
        }
        callback(null, true);
      },
    }),
  )
  async upload(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Query('folder') folder: string | undefined,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    if (!file) throw new BadRequestException('Please choose an image file to upload (field name: "file").');
    const result = await this.storage.saveImage(file, folder || 'products');
    await this.audit.log({
      userId: actorId,
      action: 'IMAGE_UPLOADED',
      entity: 'Upload',
      entityId: result.key,
      description: `Uploaded image ${result.key} (${result.storage})`,
      metadata: {
        size: result.size,
        originalSize: result.originalSize,
        mimetype: result.mimetype,
        originalMimetype: result.originalMimetype,
        converted: result.converted,
        width: result.width,
        height: result.height,
        quality: result.quality,
        storage: result.storage,
      },
      ...requestMeta(req),
    });
    return result;
  }
}
