import { SetMetadata } from '@nestjs/common';
import { Role } from '@prisma/client';

export const ROLES_KEY = 'roles';
export const MAIN_ADMIN_KEY = 'mainAdminOnly';
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);
export const MainAdminOnly = () => SetMetadata(MAIN_ADMIN_KEY, true);
