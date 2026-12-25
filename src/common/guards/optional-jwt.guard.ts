import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../interfaces/auth-user.interface';

/**
 * Populates request.user when a valid access token is present, but never rejects
 * the request. Used for public endpoints that behave differently for signed-in
 * users (guest carts, optional review metadata, etc.).
 */
@Injectable()
export class OptionalJwtGuard implements CanActivate {
  private readonly jwt = new JwtService();

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<{
      headers: Record<string, string | undefined>;
      cookies?: Record<string, string>;
      user?: unknown;
    }>();

    const header = request.headers.authorization;
    const bearer = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    const token = bearer || request.cookies?.access_token;
    if (!token) return true;

    try {
      const payload = await this.jwt.verifyAsync<JwtPayload>(token, {
        secret: this.config.get<string>('JWT_SECRET'),
      });
      if (payload.type && payload.type !== 'access') return true;
      const user = await this.prisma.user.findUnique({
        where: { id: payload.sub },
        select: {
          id: true,
          email: true,
          username: true,
          name: true,
          role: true,
          isActive: true,
          tokenVersion: true,
        },
      });
      // Treat revoked/password-reset sessions as guests on optional-auth routes.
      if (!user || !user.isActive || payload.tokenVersion !== user.tokenVersion) return true;
      request.user = {
        id: user.id,
        email: user.email,
        username: user.username,
        name: user.name,
        role: user.role,
      };
    } catch {
      // Ignore invalid tokens on optional-auth endpoints.
    }
    return true;
  }
}
