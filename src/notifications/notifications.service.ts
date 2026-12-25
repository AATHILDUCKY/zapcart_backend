import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { NotificationType, Prisma, Role } from '@prisma/client';
import { Observable, Subject } from 'rxjs';
import { isMainAdminAccount } from '../common/utils/privileges';
import { PrismaService } from '../prisma/prisma.service';

export interface NotifyInput {
  userIds: Array<string | null | undefined> | string | null | undefined;
  type?: NotificationType;
  title: string;
  body: string;
  link?: string | null;
  imageUrl?: string | null;
  data?: Prisma.InputJsonValue | null;
}

export interface NotificationEvent {
  kind: 'notification' | 'unread';
  notification?: ReturnType<NotificationsService['serialize']>;
  unreadCount?: number;
}

type TargetInput = Omit<NotifyInput, 'userIds'>;

const MAX_TITLE = 140;
const MAX_BODY = 500;

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private readonly streams = new Map<string, Subject<NotificationEvent>>();

  constructor(@Optional() private readonly prisma?: PrismaService) {}

  private get db(): PrismaService {
    if (!this.prisma) throw new Error('PrismaService is not available to NotificationsService.');
    return this.prisma;
  }

  serialize(row: {
    id: string;
    type: NotificationType;
    title: string;
    body: string;
    link: string | null;
    imageUrl: string | null;
    data: Prisma.JsonValue | null;
    isRead: boolean;
    readAt: Date | null;
    createdAt: Date;
  }) {
    return {
      id: row.id,
      type: row.type,
      title: row.title,
      body: row.body,
      link: row.link,
      imageUrl: row.imageUrl,
      data: (row.data ?? null) as Record<string, unknown> | null,
      isRead: row.isRead,
      readAt: row.readAt,
      createdAt: row.createdAt,
    };
  }

  private async unreadFor(userIds: string[]): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    if (userIds.length === 0) return result;
    try {
      const rows = await this.db.notification.groupBy({
        by: ['userId'],
        where: { userId: { in: userIds }, isRead: false },
        _count: { _all: true },
      });
      for (const row of rows) result.set(row.userId, row._count._all);
    } catch {
      // Ignore count failures — the live event still wakes clients to refetch.
    }
    return result;
  }

  /**
   * Creates notifications for one or more users and pushes them over SSE.
   * Best-effort: never throws into the calling business operation.
   */
  async push(input: NotifyInput): Promise<void> {
    if (!this.prisma) return;
    const rawIds = Array.isArray(input.userIds) ? input.userIds : [input.userIds];
    const userIds = Array.from(new Set(rawIds.filter((id): id is string => Boolean(id))));
    if (userIds.length === 0) return;

    const title = input.title.trim().slice(0, MAX_TITLE);
    const body = input.body.trim().slice(0, MAX_BODY);
    if (!title || !body) return;

    try {
      const rows = await this.db.notification.createManyAndReturn({
        data: userIds.map((userId) => ({
          userId,
          type: input.type ?? NotificationType.SYSTEM,
          title,
          body,
          link: input.link ?? null,
          imageUrl: input.imageUrl ?? null,
          data: input.data ?? undefined,
        })),
        select: {
          id: true, userId: true, type: true, title: true, body: true, link: true,
          imageUrl: true, data: true, isRead: true, readAt: true, createdAt: true,
        },
      });
      const counts = await this.unreadFor(userIds);
      for (const row of rows) {
        const subject = this.streams.get(row.userId);
        if (!subject || subject.closed) continue;
        const { userId: _userId, ...rest } = row;
        subject.next({
          kind: 'notification',
          notification: this.serialize(rest),
          unreadCount: counts.get(row.userId),
        });
      }
    } catch (error) {
      this.logger.warn(`Could not create notification: ${(error as Error).message}`);
    }
  }

  /** Fire-and-forget variant for callers that should never await notification writes. */
  fire(input: NotifyInput): void {
    void this.push(input);
  }

  private async activeUserIds(where: Prisma.UserWhereInput): Promise<string[]> {
    try {
      const users = await this.db.user.findMany({
        where: { isActive: true, ...where },
        select: { id: true, username: true, email: true, role: true },
      });
      return users.map((user) => user.id);
    } catch (error) {
      this.logger.warn(`Could not resolve notification recipients: ${(error as Error).message}`);
      return [];
    }
  }

  /** ADMIN + STAFF accounts (operations workspace). */
  async adminIds(): Promise<string[]> {
    return this.activeUserIds({ role: { in: [Role.ADMIN, Role.STAFF] } });
  }

  /** ADMIN + STAFF + CUSTOMER_SUPPORT accounts (support portal). */
  async supportIds(): Promise<string[]> {
    return this.activeUserIds({ role: { in: [Role.ADMIN, Role.STAFF, Role.CUSTOMER_SUPPORT] } });
  }

  /** Only the configured main administrator account(s). */
  async mainAdminIds(): Promise<string[]> {
    if (!this.prisma) return [];
    try {
      const users = await this.db.user.findMany({
        where: { isActive: true, role: Role.ADMIN },
        select: { id: true, username: true, email: true, role: true },
      });
      return users.filter((user) => isMainAdminAccount(user)).map((user) => user.id);
    } catch (error) {
      this.logger.warn(`Could not resolve main admin recipients: ${(error as Error).message}`);
      return [];
    }
  }

  /** ADMIN + FINANCE accounts (finance workspace). */
  async financeIds(): Promise<string[]> {
    return this.activeUserIds({ role: { in: [Role.ADMIN, Role.FINANCE] } });
  }

  async notifyAdmins(input: TargetInput): Promise<void> {
    const userIds = await this.adminIds();
    if (userIds.length) await this.push({ ...input, userIds });
  }

  async notifySupport(input: TargetInput): Promise<void> {
    const userIds = await this.supportIds();
    if (userIds.length) await this.push({ ...input, userIds });
  }

  async notifyMainAdmins(input: TargetInput): Promise<void> {
    const userIds = await this.mainAdminIds();
    if (userIds.length) await this.push({ ...input, userIds });
  }

  async notifyFinance(input: TargetInput): Promise<void> {
    const userIds = await this.financeIds();
    if (userIds.length) await this.push({ ...input, userIds });
  }

  async notifyAdminsAndFinance(input: TargetInput): Promise<void> {
    const userIds = Array.from(new Set([...(await this.adminIds()), ...(await this.financeIds())]));
    if (userIds.length) await this.push({ ...input, userIds });
  }

  // ---------------------------------------------------------------------------
  // Feed API
  // ---------------------------------------------------------------------------

  private parseLimit(value?: string | number, fallback = 20, max = 50): number {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
    return Math.min(Math.floor(parsed), max);
  }

  async unreadCount(userId: string): Promise<number> {
    return this.db.notification.count({ where: { userId, isRead: false } });
  }

  async list(
    userId: string,
    query: { page?: string | number; limit?: string | number; unread?: string; type?: string },
  ) {
    const page = Math.max(1, Math.floor(Number(query.page) || 1));
    const limit = this.parseLimit(query.limit);
    const where: Prisma.NotificationWhereInput = { userId };
    if (query.unread === 'true' || query.unread === '1') where.isRead = false;
    if (query.type && Object.values(NotificationType).includes(query.type as NotificationType)) {
      where.type = query.type as NotificationType;
    }
    const [total, unreadCount, rows] = await Promise.all([
      this.db.notification.count({ where }),
      this.db.notification.count({ where: { userId, isRead: false } }),
      this.db.notification.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    return {
      items: rows.map((row) => this.serialize(row)),
      unreadCount,
      meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
  }

  async markRead(userId: string, id: string) {
    const existing = await this.db.notification.findFirst({ where: { id, userId } });
    if (!existing) throw new NotFoundException('Notification not found.');
    const updated = existing.isRead
      ? existing
      : await this.db.notification.update({
          where: { id },
          data: { isRead: true, readAt: new Date() },
        });
    const unreadCount = await this.unreadCount(userId);
    const subject = this.streams.get(userId);
    if (subject && !subject.closed) subject.next({ kind: 'unread', unreadCount });
    return { notification: this.serialize(updated), unreadCount };
  }

  async markAllRead(userId: string) {
    const result = await this.db.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true, readAt: new Date() },
    });
    const subject = this.streams.get(userId);
    if (subject && !subject.closed) subject.next({ kind: 'unread', unreadCount: 0 });
    return { updated: result.count, unreadCount: 0 };
  }

  async remove(userId: string, id: string) {
    const result = await this.db.notification.deleteMany({ where: { id, userId } });
    if (result.count === 0) throw new NotFoundException('Notification not found.');
    const unreadCount = await this.unreadCount(userId);
    return { success: true, unreadCount };
  }

  async clearAll(userId: string) {
    const result = await this.db.notification.deleteMany({ where: { userId } });
    const subject = this.streams.get(userId);
    if (subject && !subject.closed) subject.next({ kind: 'unread', unreadCount: 0 });
    return { deleted: result.count, unreadCount: 0 };
  }

  // ---------------------------------------------------------------------------
  // Server-Sent Events stream
  // ---------------------------------------------------------------------------

  stream(userId: string): Observable<{ data: NotificationEvent | { kind: 'ping' } }> {
    let subject = this.streams.get(userId);
    if (!subject || subject.closed) {
      subject = new Subject<NotificationEvent>();
      this.streams.set(userId, subject);
    }
    const channel = subject;
    return new Observable((subscriber) => {
      const subscription = channel.subscribe((event) => subscriber.next({ data: event }));
      // Heartbeat every 25s keeps proxies from closing idle connections.
      const heartbeat = setInterval(() => subscriber.next({ data: { kind: 'ping' } }), 25_000);
      return () => {
        subscription.unsubscribe();
        clearInterval(heartbeat);
        if (channel.observed === false && this.streams.get(userId) === channel) {
          this.streams.delete(userId);
        }
      };
    });
  }
}
