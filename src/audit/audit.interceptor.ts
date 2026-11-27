import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type Observable, tap } from 'rxjs';
import { type AuditedRequest, AuditService } from './audit.service.js';

/** Put on a route (or controller) whose writes should not appear in the audit log. */
export const NoAudit = () => SetMetadata('noAudit', true);

/**
 * Global: after a state-changing request succeeds, hands it to the audit log.
 * `tap` only sees values, so a request that fails is never recorded.
 */
@Injectable()
export class AuditInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
  ) {}

  intercept(ctx: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (ctx.getType() !== 'http') return next.handle();
    const req = ctx.switchToHttp().getRequest<AuditedRequest>();
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next.handle();
    if (this.reflector.getAllAndOverride<boolean>('noAudit', [ctx.getHandler(), ctx.getClass()])) return next.handle();
    return next.handle().pipe(tap((response) => this.audit.capture(req, response)));
  }
}
