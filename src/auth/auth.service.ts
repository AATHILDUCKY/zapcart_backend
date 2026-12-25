import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { Prisma, Role, User } from '@prisma/client';
import bcrypt from 'bcrypt';
import { createHash, randomUUID } from 'crypto';
import { Request, Response } from 'express';
import { AuditService, requestMeta } from '../audit/audit.service';
import { JwtPayload } from '../common/interfaces/auth-user.interface';
import { parseDurationToMs } from '../common/utils/helpers';
import { isMainAdminAccount, userCapabilities } from '../common/utils/privileges';
import { MailService } from '../mail/mail.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma/prisma.service';
import { ChangePasswordDto } from './dto/change-password.dto';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';

const BCRYPT_ROUNDS = 12;

type UserWithRelations = User & {
  ownedShop?: { id: string } | null;
  investorProfile?: { id: string } | null;
  deliveryPartner?: { id: string; isActive?: boolean } | null;
};

export function sanitizeUser(user: UserWithRelations) {
  return {
    id: user.id,
    email: user.email,
    username: user.username,
    name: user.name,
    phone: user.phone,
    role: user.role,
    roles: userCapabilities(user),
    isActive: user.isActive,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
    capabilities: userCapabilities(user),
    isMainAdmin: isMainAdminAccount(user),
  };
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly dummyHash = bcrypt.hashSync('voltnest-timing-equalizer', BCRYPT_ROUNDS);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    @Optional() private readonly notifications?: NotificationsService,
  ) {}

  private get accessSecret(): string {
    return this.config.get<string>('JWT_SECRET') || 'missing-access-secret';
  }

  private get refreshSecret(): string {
    return this.config.get<string>('JWT_REFRESH_SECRET') || 'missing-refresh-secret';
  }

  private get accessTtlMs(): number {
    return parseDurationToMs(this.config.get<string>('JWT_EXPIRES_IN') || '7d', 7 * 86_400_000);
  }

  private get refreshTtlMs(): number {
    return parseDurationToMs(
      this.config.get<string>('JWT_REFRESH_EXPIRES_IN') || '30d',
      30 * 86_400_000,
    );
  }

  private get cookieSecure(): boolean {
    return String(this.config.get('FRONTEND_URL') || '').startsWith('https://');
  }

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private setAuthCookies(res: Response, accessToken: string, refreshToken: string): void {
    res.cookie('access_token', accessToken, {
      httpOnly: true,
      secure: this.cookieSecure,
      sameSite: 'lax',
      path: '/',
      maxAge: this.accessTtlMs,
    });
    res.cookie('refresh_token', refreshToken, {
      httpOnly: true,
      secure: this.cookieSecure,
      sameSite: 'lax',
      path: '/api/auth',
      maxAge: this.refreshTtlMs,
    });
  }

  private clearAuthCookies(res: Response): void {
    const base = { httpOnly: true, secure: this.cookieSecure, sameSite: 'lax' as const };
    res.clearCookie('access_token', { ...base, path: '/' });
    res.clearCookie('refresh_token', { ...base, path: '/api/auth' });
  }

  private async issueTokens(user: UserWithRelations, req: Request) {
    const capabilities = userCapabilities(user);
    const basePayload: JwtPayload = {
      sub: user.id,
      email: user.email,
      role: user.role,
      name: user.name,
      username: user.username,
      capabilities,
      roles: capabilities,
      isMainAdmin: isMainAdminAccount(user),
      type: 'access',
    };
    const accessToken = await this.jwt.signAsync(basePayload, {
      secret: this.accessSecret,
      expiresIn: this.config.get<string>('JWT_EXPIRES_IN') || '7d',
    } as Record<string, unknown>);
    const refreshToken = await this.jwt.signAsync(
      { ...basePayload, type: 'refresh', jti: randomUUID() },
      {
        secret: this.refreshSecret,
        expiresIn: this.config.get<string>('JWT_REFRESH_EXPIRES_IN') || '30d',
      } as Record<string, unknown>,
    );

    const expiresAt = new Date(Date.now() + this.refreshTtlMs);
    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        tokenHash: this.hashToken(refreshToken),
        expiresAt,
        userAgent: req.headers['user-agent']?.slice(0, 250),
        ipAddress: req.ip,
      },
    });

    // Housekeeping: remove expired / long-revoked tokens for this user.
    await this.prisma.refreshToken
      .deleteMany({
        where: {
          userId: user.id,
          OR: [
            { expiresAt: { lt: new Date() } },
            { revokedAt: { not: null, lt: new Date(Date.now() - 7 * 86_400_000) } },
          ],
        },
      })
      .catch(() => undefined);

    return { accessToken, refreshToken, expiresIn: Math.floor(this.accessTtlMs / 1000) };
  }

  async register(dto: RegisterDto, req: Request, res: Response) {
    const email = dto.email.trim().toLowerCase();
    const existing = await this.prisma.user.findUnique({ where: { email } });
    if (existing) {
      throw new ConflictException('An account with this email already exists.');
    }

    const passwordHash = await bcrypt.hash(dto.password, BCRYPT_ROUNDS);
    const user = await this.prisma.user.create({
      data: {
        email,
        name: dto.name.trim(),
        phone: dto.phone?.trim() || null,
        passwordHash,
        role: Role.CUSTOMER,
        // Delivery access is granted by an administrator from Team & roles.
      },
      include: { deliveryPartner: { select: { id: true, isActive: true } } },
    });

    const tokens = await this.issueTokens(user, req);
    this.setAuthCookies(res, tokens.accessToken, tokens.refreshToken);
    this.mail.sendWelcome(user.email, user.name).catch((err) =>
      this.logger.warn(`Welcome email could not be queued: ${err.message}`),
    );
    void this.notifications?.push({
      userIds: user.id,
      type: 'ACCOUNT',
      title: `Welcome to ZapCart, ${user.name.split(' ')[0]}!`,
      body: 'Browse curated tech, track your orders and get delivery updates right here.',
      link: '/',
    });
    void this.notifications?.notifyAdmins({
      type: 'ACCOUNT',
      title: 'New customer registered',
      body: `${user.name} (${user.email}) created an account.`,
      link: '/admin/customers',
      data: { userId: user.id },
    });
    await this.audit.log({
      userId: user.id,
      action: 'USER_REGISTERED',
      entity: 'User',
      entityId: user.id,
      description: `New customer registered: ${user.email}`,
      ...requestMeta(req),
    });

    return { user: sanitizeUser(user), ...tokens };
  }

  async login(dto: LoginDto, req: Request, res: Response) {
    const identifier = (dto.identifier || dto.email || dto.username || '').trim().toLowerCase();
    if (!identifier) throw new BadRequestException('Email or username is required.');

    const user = await this.prisma.user.findFirst({
      where: { OR: [{ email: identifier }, { username: identifier }] },
      include: {
        ownedShop: { select: { id: true } },
        investorProfile: { select: { id: true } },
        deliveryPartner: { select: { id: true, isActive: true } },
      },
    });

    if (!user) {
      await bcrypt.compare(dto.password, this.dummyHash);
      throw new UnauthorizedException('Invalid email/username or password.');
    }

    const maxAttempts = Number(this.config.get('LOGIN_MAX_ATTEMPTS') || 5);
    const lockMinutes = Number(this.config.get('LOGIN_LOCK_MINUTES') || 15);
    const now = new Date();

    if (user.lockedUntil && user.lockedUntil > now) {
      const minutes = Math.max(1, Math.ceil((user.lockedUntil.getTime() - now.getTime()) / 60_000));
      throw new HttpException(
        `Too many failed login attempts. Your account is temporarily locked. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    if (!user.isActive) {
      throw new UnauthorizedException('This account has been deactivated. Please contact support.');
    }

    const passwordValid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!passwordValid) {
      const attempts = (user.lockedUntil && user.lockedUntil <= now ? 0 : user.failedLoginAttempts) + 1;
      const willLock = attempts >= maxAttempts;
      await this.prisma.user.update({
        where: { id: user.id },
        data: {
          failedLoginAttempts: attempts,
          lockedUntil: willLock ? new Date(now.getTime() + lockMinutes * 60_000) : null,
        },
      });
      await this.audit.log({
        userId: user.id,
        action: 'LOGIN_FAILED',
        entity: 'User',
        entityId: user.id,
        description: `Failed login attempt ${attempts}/${maxAttempts}`,
        ...requestMeta(req),
      });
      if (willLock) {
        throw new HttpException(
          `Too many failed login attempts. Your account has been locked for ${lockMinutes} minutes.`,
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new UnauthorizedException('Invalid email/username or password.');
    }

    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: { failedLoginAttempts: 0, lockedUntil: null, lastLoginAt: now },
      include: {
        ownedShop: { select: { id: true } },
        investorProfile: { select: { id: true } },
        deliveryPartner: { select: { id: true, isActive: true } },
      },
    });

    const tokens = await this.issueTokens(updated, req);
    this.setAuthCookies(res, tokens.accessToken, tokens.refreshToken);
    await this.audit.log({
      userId: user.id,
      action: 'LOGIN_SUCCESS',
      entity: 'User',
      entityId: user.id,
      description: `${updated.role} signed in: ${updated.email}`,
      ...requestMeta(req),
    });

    return { user: sanitizeUser(updated), ...tokens };
  }

  async refresh(tokenFromBody: string | undefined, req: Request, res: Response) {
    const token = req.cookies?.refresh_token || tokenFromBody;
    if (!token) throw new UnauthorizedException('Refresh token is missing.');

    let payload: JwtPayload;
    try {
      payload = await this.jwt.verifyAsync<JwtPayload>(token, { secret: this.refreshSecret });
    } catch {
      this.clearAuthCookies(res);
      throw new UnauthorizedException('Refresh token is invalid or expired. Please sign in again.');
    }
    if (payload.type !== 'refresh') {
      throw new UnauthorizedException('Invalid refresh token.');
    }

    const tokenHash = this.hashToken(token);
    const stored = await this.prisma.refreshToken.findUnique({ where: { tokenHash } });
    if (!stored) {
      this.clearAuthCookies(res);
      throw new UnauthorizedException('Session is no longer valid. Please sign in again.');
    }
    if (stored.revokedAt) {
      // Token reuse detected: revoke every active session for this user.
      await this.prisma.refreshToken.updateMany({
        where: { userId: stored.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      this.clearAuthCookies(res);
      throw new UnauthorizedException('Session reuse detected. Please sign in again.');
    }
    if (stored.expiresAt <= new Date()) {
      this.clearAuthCookies(res);
      throw new UnauthorizedException('Session has expired. Please sign in again.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: stored.userId },
      include: {
        ownedShop: { select: { id: true } },
        investorProfile: { select: { id: true } },
        deliveryPartner: { select: { id: true, isActive: true } },
      },
    });
    if (!user || !user.isActive) {
      this.clearAuthCookies(res);
      throw new UnauthorizedException('Your account is inactive or no longer exists.');
    }

    await this.prisma.refreshToken.update({
      where: { id: stored.id },
      data: { revokedAt: new Date() },
    });

    const tokens = await this.issueTokens(user, req);
    this.setAuthCookies(res, tokens.accessToken, tokens.refreshToken);
    return { user: sanitizeUser(user), ...tokens };
  }

  async logout(tokenFromBody: string | undefined, req: Request, res: Response) {
    const token = req.cookies?.refresh_token || tokenFromBody;
    if (token) {
      const tokenHash = this.hashToken(token);
      await this.prisma.refreshToken
        .updateMany({ where: { tokenHash, revokedAt: null }, data: { revokedAt: new Date() } })
        .catch(() => undefined);
    }
    this.clearAuthCookies(res);
    return { success: true };
  }

  async changePassword(userId: string, dto: ChangePasswordDto, res: Response) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UnauthorizedException('Account not found.');
    const valid = await bcrypt.compare(dto.currentPassword, user.passwordHash);
    if (!valid) throw new BadRequestException('Current password is incorrect.');
    if (await bcrypt.compare(dto.newPassword, user.passwordHash)) {
      throw new BadRequestException('New password must be different from your current password.');
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, BCRYPT_ROUNDS);
    await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: user.id }, data: { passwordHash } }),
      this.prisma.refreshToken.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);
    this.clearAuthCookies(res);
    await this.audit.log({
      userId: user.id,
      action: 'PASSWORD_CHANGED',
      entity: 'User',
      entityId: user.id,
      description: 'User changed their password; all sessions were revoked.',
    });
    return { success: true, message: 'Password updated. Please sign in again.' };
  }
}

export type SafeUser = ReturnType<typeof sanitizeUser>;
export const PRISMA_UNIQUE_ERROR = Prisma.PrismaClientKnownRequestError;
