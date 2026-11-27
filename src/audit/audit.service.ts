import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types, isValidObjectId } from 'mongoose';
import type { AuthUser } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { areaOf, importSentence, isExcluded, labelOf, routeOf, sentence, summarize } from './audit.rules.js';
import { AuditEntry } from './audit.schemas.js';

/** The parts of an HTTP request the log reads. Headers, query strings and files are never touched. */
export interface AuditedRequest {
  method: string;
  route?: { path?: unknown };
  params?: Record<string, unknown>;
  body?: unknown;
  user?: AuthUser;
}

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const idOf = (v: unknown) => (typeof v === 'string' && /^[a-f0-9]{24}$/i.test(v) && isValidObjectId(v) ? v : '');

@Injectable()
export class AuditService {
  private readonly log = new Logger('Audit');
  private readonly pending = new Set<Promise<unknown>>();

  constructor(@InjectModel(AuditEntry.name) readonly entries: Model<AuditEntry>) {}

  /** The entry for a request that succeeded, or null when it is not one to record. */
  build(req: AuditedRequest, response: unknown, now = new Date()): AuditEntry | null {
    const user = req.user;
    if (!user || !WRITES.has(req.method) || typeof req.route?.path !== 'string') return null;
    const route = routeOf(req.route.path);
    if (isExcluded(route)) return null;
    const result = (response && typeof response === 'object' ? response : {}) as Record<string, unknown>;
    // Bambu asking for the emailed code is a step in signing in: nothing was changed yet.
    if (result.step === 'code') return null;

    const params = req.params ?? {};
    const support = user.role === Role.SuperAdmin;
    // A farm user's entry always goes to their own farm. Only for the platform's staff is the farm
    // they acted on read from the request: the address, the new farm's id, or the farm they named.
    const named = ((req.body ?? {}) as Record<string, unknown>).tenantId;
    const tenant = support
      ? idOf(params.tenantId) ||
        (route.startsWith('/admin/tenants/') ? idOf(params.id) : '') ||
        (route === '/admin/tenants' ? idOf(result.id) : '') ||
        idOf(named)
      : user.tenantId
        ? String(user.tenantId)
        : '';
    if (!tenant) return null;

    const area = areaOf(route);
    const actor = support ? 'Platform support' : user.name;
    const changes = summarize(area, req.body);
    const summary =
      route === '/import/:kind/commit'
        ? importSentence(actor, String(params.kind ?? ''), result)
        : sentence(actor, req.method, route, labelOf(response, req.body, area), area);
    return {
      tenantId: new Types.ObjectId(tenant),
      at: now,
      userId: support || !isValidObjectId(user.id) ? null : new Types.ObjectId(user.id),
      userName: actor,
      userRole: user.role,
      platformSupport: support,
      area,
      summary,
      method: req.method,
      route,
      recordId: (req.method === 'POST' ? idOf(result.id) : '') || idOf(params.id) || idOf(result.id),
      changes,
    };
  }

  /** Records the request without making it wait. Never throws: the log must not break a request. */
  capture(req: AuditedRequest, response: unknown) {
    try {
      const entry = this.build(req, response);
      if (!entry) return;
      const write: Promise<unknown> = this.entries
        .create(entry)
        .catch((e) => this.log.warn(`Could not write the audit log: ${(e as Error).message}`))
        .finally(() => this.pending.delete(write));
      this.pending.add(write);
    } catch (e) {
      this.log.warn(`Could not build an audit entry: ${(e as Error).message}`);
    }
  }

  /** Waits for writes still on their way, so a read right after a change sees it. */
  async flush() {
    await Promise.all([...this.pending]);
  }
}
