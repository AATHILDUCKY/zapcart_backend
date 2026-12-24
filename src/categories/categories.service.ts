import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AuditService, requestMeta } from '../audit/audit.service';
import { sanitizeText, toSlug } from '../common/utils/helpers';
import { PrismaService } from '../prisma/prisma.service';
import { CreateCategoryDto, UpdateCategoryDto } from './dto/category.dto';

@Injectable()
export class CategoriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async listPublic() {
    const categories = await this.prisma.category.findMany({
      where: { isActive: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: {
        _count: { select: { products: { where: { isActive: true, deletedAt: null } } } },
      },
    });
    return categories.map(({ _count, ...category }) => ({ ...category, productCount: _count.products }));
  }

  async findBySlug(slug: string) {
    const category = await this.prisma.category.findFirst({
      where: { slug, isActive: true },
      include: {
        _count: { select: { products: { where: { isActive: true, deletedAt: null } } } },
      },
    });
    if (!category) throw new NotFoundException('Category not found.');
    const { _count, ...rest } = category;
    return { ...rest, productCount: _count.products };
  }

  async listAdmin() {
    const categories = await this.prisma.category.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      include: { _count: { select: { products: true } } },
    });
    return categories.map(({ _count, ...category }) => ({ ...category, productCount: _count.products }));
  }

  private async uniqueSlug(base: string, excludeId?: string): Promise<string> {
    const root = toSlug(base);
    let candidate = root;
    let counter = 2;
    while (true) {
      const existing = await this.prisma.category.findUnique({ where: { slug: candidate } });
      if (!existing || existing.id === excludeId) return candidate;
      candidate = `${root}-${counter++}`;
    }
  }

  async create(dto: CreateCategoryDto, actorId: string, req: { ip?: string; headers?: Record<string, unknown> }) {
    const slug = await this.uniqueSlug(dto.slug || dto.name);
    const category = await this.prisma.category.create({
      data: {
        name: sanitizeText(dto.name, 80),
        slug,
        description: dto.description ? sanitizeText(dto.description, 500) : null,
        imageUrl: dto.imageUrl?.trim() || null,
        isActive: dto.isActive ?? true,
        sortOrder: dto.sortOrder ?? 0,
      },
    });
    await this.audit.log({
      userId: actorId,
      action: 'CATEGORY_CREATED',
      entity: 'Category',
      entityId: category.id,
      description: `Created category "${category.name}"`,
      ...requestMeta(req),
    });
    return category;
  }

  async update(
    id: string,
    dto: UpdateCategoryDto,
    actorId: string,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const existing = await this.prisma.category.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Category not found.');
    let slug: string | undefined;
    if (dto.slug && dto.slug !== existing.slug) slug = await this.uniqueSlug(dto.slug, id);
    else if (dto.name && dto.name !== existing.name && !dto.slug) {
      // Keep the existing slug stable unless explicitly changed.
      slug = undefined;
    }
    const data: Prisma.CategoryUpdateInput = {
      name: dto.name !== undefined ? sanitizeText(dto.name, 80) : undefined,
      slug,
      description: dto.description !== undefined ? sanitizeText(dto.description, 500) || null : undefined,
      imageUrl: dto.imageUrl !== undefined ? dto.imageUrl.trim() || null : undefined,
      isActive: dto.isActive,
      sortOrder: dto.sortOrder,
    };
    const category = await this.prisma.category.update({ where: { id }, data });
    await this.audit.log({
      userId: actorId,
      action: 'CATEGORY_UPDATED',
      entity: 'Category',
      entityId: id,
      description: `Updated category "${category.name}"`,
      metadata: { changes: dto as Record<string, unknown> },
      ...requestMeta(req),
    });
    return category;
  }

  async remove(id: string, actorId: string, req: { ip?: string; headers?: Record<string, unknown> }) {
    const existing = await this.prisma.category.findUnique({
      where: { id },
      include: { _count: { select: { products: true } } },
    });
    if (!existing) throw new NotFoundException('Category not found.');
    if (existing._count.products > 0) {
      throw new ConflictException('This category still has products. Move or delete them first.');
    }
    await this.prisma.category.delete({ where: { id } });
    await this.audit.log({
      userId: actorId,
      action: 'CATEGORY_DELETED',
      entity: 'Category',
      entityId: id,
      description: `Deleted category "${existing.name}"`,
      ...requestMeta(req),
    });
    return { success: true };
  }
}
