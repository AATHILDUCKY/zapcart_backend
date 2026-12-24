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
        isActive: true,
        ownedShop: { select: { id: true } },
        investorProfile: { select: { id: true } },
        deliveryPartner: { select: { id: true, isActive: true } },
      },
    });
    if (!user || !user.isActive) {
      throw new UnauthorizedException('Your account is inactive or no longer exists.');
    }
    return {
      id: user.id,
      email: user.email,
      username: user.username,
      name: user.name,
      phone: user.phone,
      role: user.role,
      capabilities: userCapabilities(user),
      isMainAdmin: isMainAdminAccount(user),
    };
  }
}
