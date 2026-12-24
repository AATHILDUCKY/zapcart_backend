import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { JwtPayload } from '../interfaces/auth-user.interface';

/**
 * Populates request.user when a valid access token is present, but never rejects
 * the request. Used for public endpoints that behave differently for signed-in
 * users (guest carts, optional review metadata, etc.).
 */
@Injectable()
export class OptionalJwtGuard implements CanActivate {
  private readonly jwt = new JwtService();

  constructor(private readonly config: ConfigService) {}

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
      request.user = {
        id: payload.sub,
        email: payload.email,
        username: payload.username,
        name: payload.name,
        role: payload.role,
      };
    } catch {
      // Ignore invalid tokens on optional-auth endpoints.
    }
    return true;
  }
}
