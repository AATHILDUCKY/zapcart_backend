import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { AuthUser, JwtPayload } from '../../common/interfaces/auth-user.interface';
import { PrismaService } from '../../prisma/prisma.service';
import { isMainAdminAccount, userCapabilities } from '../../common/utils/privileges';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromExtractors([
        ExtractJwt.fromAuthHeaderAsBearerToken(),
        (request: { cookies?: Record<string, string> }) => request?.cookies?.access_token || null,
      ]),
      ignoreExpiration: false,
      secretOrKey: config.get<string>('JWT_SECRET') || 'missing-secret',
    });
  }

  async validate(payload: JwtPayload): Promise<AuthUser> {
    if (payload.type && payload.type !== 'access') {
      throw new UnauthorizedException('Invalid token type.');
    }
    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        email: true,
        username: true,
        name: true,
        phone: true,
        role: true,
        roles: true,
        isActive: true,
        tokenVersion: true,
        ownedShop: { select: { id: true } },
        investorProfile: { select: { id: true } },
        deliveryPartner: { select: { id: true, isActive: true } },
      },
    });
    if (!user || !user.isActive) {
      throw new UnauthorizedException('Your account is inactive or no longer exists.');
    }
    if (payload.tokenVersion !== user.tokenVersion) {
      throw new UnauthorizedException('Your session has expired. Please sign in again.');
    }
    const capabilities = userCapabilities(user);
    const isMainAdmin = isMainAdminAccount(user);
    const payloadCaps = payload.capabilities;
    const roleChanged = payload.role !== user.role;
    const capsChanged =
      payloadCaps !== undefined &&
      [...payloadCaps].sort().join(',') !== [...capabilities].sort().join(',');
    const adminChanged =
      payload.isMainAdmin !== undefined && payload.isMainAdmin !== isMainAdmin;
    if (roleChanged || capsChanged || adminChanged) {
      // The account's role or granted capabilities changed after this token
      // was issued. Force a refresh so the client reloads the correct workspace.
      throw new UnauthorizedException('Your access has changed. Please refresh your session.');
    }
    return {
      id: user.id,
      email: user.email,
      username: user.username,
      name: user.name,
      phone: user.phone,
      role: user.role,
      capabilities,
      isMainAdmin,
    };
  }
}
