import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Role } from '@prisma/client';
import { AuthUser } from '../common/interfaces/auth-user.interface';

@Injectable()
export class FinanceAccessGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const user = context.switchToHttp().getRequest<{ user?: AuthUser }>().user;
    if (
      user?.isMainAdmin ||
      user?.role === Role.FINANCE ||
      (user?.capabilities ?? []).includes(Role.FINANCE)
    ) {
      return true;
    }
    throw new ForbiddenException('Finance manager or main administrator access is required.');
  }
}
