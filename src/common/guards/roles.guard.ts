import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role } from '@prisma/client';
import { MAIN_ADMIN_KEY, ROLES_KEY } from '../decorators/roles.decorator';
import { AuthUser } from '../interfaces/auth-user.interface';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRoles = this.reflector.getAllAndOverride<Role[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    const mainAdminOnly = this.reflector.getAllAndOverride<boolean>(MAIN_ADMIN_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if ((!requiredRoles || requiredRoles.length === 0) && !mainAdminOnly) return true;

    const request = context.switchToHttp().getRequest<{ user?: AuthUser }>();
    const user = request.user;
    if (!user) throw new ForbiddenException('You do not have permission to perform this action.');
    if (requiredRoles && requiredRoles.length > 0) {
      // Capabilities include granted member access (for example DELIVERY, which
      // an administrator enables per member) in addition to the primary role.
      const allowed = requiredRoles.includes(user.role) || (user.capabilities ?? []).some((cap) => requiredRoles.includes(cap));
      if (!allowed) throw new ForbiddenException('You do not have permission to perform this action.');
    }
    if (mainAdminOnly && !user.isMainAdmin) {
      throw new ForbiddenException('Main administrator access is required for this action.');
    }
    return true;
  }
}
