import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { OrderStatus, Prisma } from '@prisma/client';
import { AuditService, requestMeta } from '../audit/audit.service';
import { parsePagination, sanitizeText } from '../common/utils/helpers';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateReviewDto, ModerateReviewDto } from './dto/review.dto';

@Injectable()
export class ReviewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  async listByProduct(productId: string, query: Record<string, string | undefined>) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, isActive: true, deletedAt: null },
      select: { id: true },
    });
    if (!product) throw new NotFoundException('Product not found.');
    const { page, limit, skip } = parsePagination(query.page, query.limit, 5, 50);

    // Two queries: the requested page + a per-star count used for the summary
    // and distribution (no full ratings scan in memory).
    const [reviews, ratingGroups] = await Promise.all([
      this.prisma.review.findMany({
        where: { productId, isApproved: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip,
        take: limit,
        include: { user: { select: { id: true, name: true } } },
      }),
      this.prisma.review.groupBy({
        by: ['rating'],
        where: { productId, isApproved: true },
        _count: { _all: true },
      }),
    ]);

    const distribution: Record<string, number> = { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 };
    let count = 0;
    let ratingSum = 0;
    for (const group of ratingGroups) {
      const stars = group._count._all;
      distribution[String(group.rating)] = stars;
      count += stars;
      ratingSum += group.rating * stars;
    }
    const rating = count > 0 ? Math.round((ratingSum / count) * 10) / 10 : 0;
    const total = count;
    const totalPages = Math.ceil(total / limit);

    return {
      items: reviews.map((review) => ({
        id: review.id,
        rating: review.rating,
        title: review.title,
        comment: review.comment,
        isVerifiedPurchase: review.isVerifiedPurchase,
        createdAt: review.createdAt,
        user: review.user,
      })),
      summary: { rating, count, distribution },
      meta: { page, limit, total, totalPages, hasMore: page * limit < total },
    };
  }

  /** True when the user has a delivered order for this product that was not fully returned. */
  private async hasPurchased(userId: string, productId: string): Promise<boolean> {
    const rows = await this.prisma.orderItem.findMany({
      where: { productId, order: { userId, status: OrderStatus.DELIVERED } },
      select: { quantity: true, returnedQty: true },
    });
    return rows.some((row) => row.quantity - row.returnedQty > 0);
  }

  private async findMine(userId: string, productId: string) {
    return this.prisma.review.findUnique({
      where: { productId_userId: { productId, userId } },
    });
  }

  private serializeMine(review: {
    id: string;
    rating: number;
    title: string | null;
    comment: string;
    isVerifiedPurchase: boolean;
    isApproved: boolean;
    createdAt: Date;
    updatedAt: Date;
  }) {
    return {
      id: review.id,
      rating: review.rating,
      title: review.title,
      comment: review.comment,
      isVerifiedPurchase: review.isVerifiedPurchase,
      isApproved: review.isApproved,
      createdAt: review.createdAt,
      updatedAt: review.updatedAt,
    };
  }

  /**
   * Products from delivered orders the signed-in customer hasn't reviewed yet.
   * Newest deliveries first, one entry per product.
   */
  async pendingForUser(userId: string) {
    const items = await this.prisma.orderItem.findMany({
      where: { order: { userId, status: OrderStatus.DELIVERED } },
      orderBy: { createdAt: 'desc' },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            slug: true,
            images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }], take: 1 },
            shop: { select: { name: true } },
          },
        },
        order: { select: { id: true, orderNumber: true, deliveredAt: true, createdAt: true } },
      },
    });
    const eligible = items
      .filter((item) => item.product && item.quantity - item.returnedQty > 0)
      .sort((a, b) => {
        const aTime = (a.order.deliveredAt ?? a.order.createdAt).getTime();
        const bTime = (b.order.deliveredAt ?? b.order.createdAt).getTime();
        return bTime - aTime;
      });
    if (eligible.length === 0) return { items: [], count: 0 };

    const productIds = Array.from(new Set(eligible.map((item) => item.productId)));
    const reviewed = await this.prisma.review.findMany({
      where: { userId, productId: { in: productIds } },
      select: { productId: true },
    });
    const reviewedIds = new Set(reviewed.map((row) => row.productId));

    const seen = new Set<string>();
    const pending: Array<{
      productId: string;
      productName: string;
      productSlug: string;
      imageUrl: string | null;
      orderId: string;
      orderNumber: string;
      deliveredAt: Date;
      storeName: string | null;
    }> = [];
    for (const item of eligible) {
      if (reviewedIds.has(item.productId) || seen.has(item.productId) || !item.product) continue;
      seen.add(item.productId);
      pending.push({
        productId: item.product.id,
        productName: item.product.name,
        productSlug: item.product.slug,
        imageUrl: item.product.images[0]?.url ?? null,
        orderId: item.order.id,
        orderNumber: item.order.orderNumber,
        deliveredAt: item.order.deliveredAt ?? item.order.createdAt,
        storeName: item.product.shop?.name ?? null,
      });
      if (pending.length >= 8) break;
    }
    return { items: pending, count: pending.length };
  }

  /** Tells the product page whether the signed-in customer may review this product. */
  async eligibility(userId: string, productId: string) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, isActive: true, deletedAt: null },
      select: { id: true },
    });
    if (!product) throw new NotFoundException('Product not found.');
    const [purchased, existing] = await Promise.all([
      this.hasPurchased(userId, productId),
      this.findMine(userId, productId),
    ]);
    return {
      canReview: purchased && !existing,
      purchased,
      alreadyReviewed: Boolean(existing),
      review: existing ? this.serializeMine(existing) : null,
    };
  }

  async create(
    userId: string,
    productId: string,
    dto: CreateReviewDto,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, isActive: true, deletedAt: null },
      select: { id: true, name: true, slug: true },
    });
    if (!product) throw new NotFoundException('Product not found.');
    const existing = await this.findMine(userId, productId);
    if (existing) throw new ConflictException('You have already reviewed this product.');
    if (!(await this.hasPurchased(userId, productId))) {
      throw new ForbiddenException(
        'Only customers who bought and received this product can review it.',
      );
    }

    const review = await this.prisma.review.create({
      data: {
        productId,
        userId,
        rating: dto.rating,
        title: dto.title ? sanitizeText(dto.title, 100) : null,
        comment: sanitizeText(dto.comment, 2000),
        isVerifiedPurchase: true,
        isApproved: true,
      },
      include: { user: { select: { id: true, name: true } } },
    });
    await this.audit.log({
      userId,
      action: 'REVIEW_SUBMITTED',
      entity: 'Review',
      entityId: review.id,
      description: `Verified review submitted for "${product.name}" (${review.rating}/5)`,
      ...requestMeta(req),
    });
    void this.notifications?.push({
      userIds: userId,
      type: 'REVIEW',
      title: 'Review published',
      body: `Your ${review.rating}-star review for ${product.name} is now live. Thanks for sharing!`,
      link: `/products/${product.slug}`,
      data: { reviewId: review.id, productId },
    });
    return {
      review,
      message: 'Thank you! Your review is now live.',
    };
  }

  /** Edit the signed-in customer's own review (re-validates the purchase). */
  async updateMine(
    userId: string,
    productId: string,
    dto: CreateReviewDto,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId },
      select: { id: true, name: true, slug: true },
    });
    if (!product) throw new NotFoundException('Product not found.');
    const existing = await this.findMine(userId, productId);
    if (!existing) throw new NotFoundException('You have not reviewed this product yet.');
    const purchased = await this.hasPurchased(userId, productId);
    const review = await this.prisma.review.update({
      where: { id: existing.id },
      data: {
        rating: dto.rating,
        title: dto.title ? sanitizeText(dto.title, 100) : null,
        comment: sanitizeText(dto.comment, 2000),
        isVerifiedPurchase: purchased,
        isApproved: purchased || existing.isApproved,
      },
      include: { user: { select: { id: true, name: true } } },
    });
    await this.audit.log({
      userId,
      action: 'REVIEW_UPDATED',
      entity: 'Review',
      entityId: review.id,
      description: `Review updated for "${product.name}" (${review.rating}/5)`,
      ...requestMeta(req),
    });
    return { review, message: 'Your review was updated.' };
  }

  /** Remove the signed-in customer's own review so it can be written again. */
  async removeMine(
    userId: string,
    productId: string,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const existing = await this.findMine(userId, productId);
    if (!existing) throw new NotFoundException('You have not reviewed this product yet.');
    await this.prisma.review.delete({ where: { id: existing.id } });
    await this.audit.log({
      userId,
      action: 'REVIEW_DELETED',
      entity: 'Review',
      entityId: existing.id,
      description: `Customer removed own review (${existing.rating}/5)`,
      ...requestMeta(req),
    });
    return { success: true, message: 'Your review was removed.' };
  }

  async listAdmin(query: Record<string, string | undefined>) {
    const { page, limit, skip } = parsePagination(query.page, query.limit, 15, 100);
    const where: Prisma.ReviewWhereInput = {};
    if (query.approved === 'true') where.isApproved = true;
    if (query.approved === 'false') where.isApproved = false;
    const q = (query.search || '').trim().slice(0, 100);
    if (q) {
      where.OR = [
        { comment: { contains: q, mode: 'insensitive' } },
        { title: { contains: q, mode: 'insensitive' } },
        { product: { name: { contains: q, mode: 'insensitive' } } },
        { user: { name: { contains: q, mode: 'insensitive' } } },
        { user: { email: { contains: q, mode: 'insensitive' } } },
      ];
    }
    const [total, reviews, pendingCount] = await Promise.all([
      this.prisma.review.count({ where }),
      this.prisma.review.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          user: { select: { id: true, name: true, email: true } },
          product: {
            select: {
              id: true,
              name: true,
              slug: true,
              images: { orderBy: [{ isPrimary: 'desc' }, { sortOrder: 'asc' }], take: 1 },
            },
          },
        },
      }),
      this.prisma.review.count({ where: { isApproved: false } }),
    ]);
    return {
      items: reviews.map((review) => ({
        ...review,
        product: {
          id: review.product.id,
          name: review.product.name,
          slug: review.product.slug,
          imageUrl: review.product.images[0]?.url ?? null,
        },
      })),
      pendingCount,
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  async moderate(
    id: string,
    dto: ModerateReviewDto,
    actorId: string,
    req: { ip?: string; headers?: Record<string, unknown> },
  ) {
    const existing = await this.prisma.review.findUnique({
      where: { id },
      include: { product: { select: { name: true, slug: true } } },
    });
    if (!existing) throw new NotFoundException('Review not found.');
    const isApproved = dto.isApproved ?? true;
    const review = await this.prisma.review.update({ where: { id }, data: { isApproved } });
    await this.audit.log({
      userId: actorId,
      action: 'REVIEW_MODERATED',
      entity: 'Review',
      entityId: id,
      description: `Review ${isApproved ? 'approved' : 'unapproved'} (${existing.rating}/5)`,
      ...requestMeta(req),
    });
    void this.notifications?.push({
      userIds: existing.userId,
      type: 'REVIEW',
      title: isApproved ? 'Review approved' : 'Review not published',
      body: isApproved
        ? `Your ${existing.rating}-star review for ${existing.product?.name ?? 'a product'} is now live.`
        : `Your review for ${existing.product?.name ?? 'a product'} was not published after moderation.`,
      link: existing.product?.slug ? `/products/${existing.product.slug}` : '/account',
      data: { reviewId: id, isApproved },
    });
    return review;
  }

  async remove(id: string, actorId: string, req: { ip?: string; headers?: Record<string, unknown> }) {
    const existing = await this.prisma.review.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Review not found.');
    await this.prisma.review.delete({ where: { id } });
    await this.audit.log({
      userId: actorId,
      action: 'REVIEW_DELETED',
      entity: 'Review',
      entityId: id,
      description: `Deleted review (${existing.rating}/5)`,
      ...requestMeta(req),
    });
    return { success: true };
  }
}
