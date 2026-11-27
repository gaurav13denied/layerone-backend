import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  createParamDecorator,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Tenant, User } from '../schemas/index.js';
import { passesCsrf, readSessionCookie } from '../security/session-cookie.js';
import { Role } from './constants.js';

export interface AuthUser {
  id: string;
  /** null for super admins */
  tenantId: Types.ObjectId | null;
  role: Role;
  name: string;
  email: string;
}

export const Public = () => SetMetadata('isPublic', true);
export const Roles = (...roles: Role[]) => SetMetadata('roles', roles);
export const CurrentUser = createParamDecorator(
  (_: unknown, ctx: ExecutionContext): AuthUser => ctx.switchToHttp().getRequest().user,
);

/**
 * Global guard: every route needs a valid token unless marked @Public(). The
 * token comes from "Authorization: Bearer" (API clients) or from the website's
 * session cookie (which must also pass the CSRF check to change anything).
 * The user and their tenant are re-read on each request, so deactivating a
 * user or suspending a tenant takes effect immediately.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>('isPublic', targets)) return true;

    const req = ctx.switchToHttp().getRequest();
    const header: string | undefined = req.headers.authorization;
    // a Bearer header, good or bad, is used on its own: no falling back to the cookie
    const bearer = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    const token = bearer ?? readSessionCookie(req);
    if (!token) throw new UnauthorizedException('Sign in to continue');

    let payload: { sub: string; tv?: number };
    try {
      payload = await this.jwt.verifyAsync(token);
    } catch {
      throw new UnauthorizedException('Session expired, sign in again');
    }

    const user = await this.users.findById(payload.sub).lean();
    if (!user || !user.active) throw new UnauthorizedException('Account is not active');
    // changing or resetting a password raises tokenVersion and ends older sessions
    if ((payload.tv ?? 0) !== (user.tokenVersion ?? 0)) {
      throw new UnauthorizedException('Session expired, sign in again');
    }
    if (bearer === undefined && !passesCsrf(req)) {
      throw new ForbiddenException('This request did not come from the LayerOne website');
    }

    if (user.role !== Role.SuperAdmin) {
      const tenant = user.tenantId
        ? await this.tenants.findById(user.tenantId).select('status').lean()
        : null;
      if (!tenant) throw new UnauthorizedException('Account is not linked to a farm');
      if (tenant.status !== 'active') throw new ForbiddenException('This account is suspended');
    }

    req.user = {
      id: String(user._id),
      tenantId: user.tenantId ?? null,
      role: user.role,
      name: user.name,
      email: user.email,
    } satisfies AuthUser;

    const roles = this.reflector.getAllAndOverride<Role[]>('roles', targets);
    if (roles?.length && !roles.includes(user.role)) {
      throw new ForbiddenException('You do not have access to this');
    }
    return true;
  }
}
