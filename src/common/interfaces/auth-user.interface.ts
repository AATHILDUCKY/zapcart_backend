import { Role } from '@prisma/client';

export interface AuthUser {
  id: string;
  email: string;
  username?: string | null;
  name: string;
  phone?: string | null;
  role: Role;
  capabilities: Role[];
  isMainAdmin: boolean;
}

export interface JwtPayload {
  sub: string;
  email: string;
  role: Role;
  name: string;
  username?: string | null;
  capabilities?: Role[];
  roles?: Role[];
  isMainAdmin?: boolean;
  tokenVersion?: number;
  type?: 'access' | 'refresh';
  jti?: string;
  iat?: number;
  exp?: number;
}
