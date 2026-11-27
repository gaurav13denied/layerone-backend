import { Controller, Get, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import { IsInt, IsMongoId, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { Types } from 'mongoose';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { dayStartIst, addDaysYmd } from '../reports/reports.calc.js';
import { AREA_LABELS } from './audit.rules.js';
import { AUDIT_RETENTION_DAYS } from './audit.schemas.js';
import { AuditService } from './audit.service.js';

const YMD = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

class AuditQuery {
  @IsOptional() @IsMongoId() userId?: string;
  /** '' or one of the area keys; `support` = only what the platform's staff did. */
  @IsOptional() @IsString() @MaxLength(30) area?: string;
  @IsOptional() @Matches(YMD, { message: 'from must be a date like 2026-11-27' }) from?: string;
  @IsOptional() @Matches(YMD, { message: 'to must be a date like 2026-11-27' }) to?: string;
  @IsOptional() @IsString() @MaxLength(80) q?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The farm's change history. Owner / admin only; read-only. */
@Roles(Role.TenantAdmin)
@Controller('audit')
export class AuditController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  async list(@CurrentUser() me: AuthUser, @Query() query: AuditQuery) {
    await this.audit.flush();
    const tenantId = new Types.ObjectId(String(me.tenantId));
    const filter: Record<string, unknown> = { tenantId };
    if (query.userId) filter.userId = new Types.ObjectId(query.userId);
    if (query.area === 'support') filter.platformSupport = true;
    else if (query.area) filter.area = String(query.area);
    const at: Record<string, Date> = {};
    if (query.from) at.$gte = dayStartIst(query.from);
    if (query.to) at.$lt = dayStartIst(addDaysYmd(query.to, 1));
    if (Object.keys(at).length) filter.at = at;
    const needle = (query.q ?? '').trim();
    if (needle) {
      const re = new RegExp(escapeRegex(needle), 'i');
      filter.$or = [{ summary: re }, { userName: re }, { 'changes.value': re }];
    }
    const limit = query.limit ?? 50;
    const page = query.page ?? 1;
    const since = new Date(Date.now() - 7 * 86_400_000);
    const [rows, total, lastWeek, areas, users] = await Promise.all([
      this.audit.entries.find(filter as never).sort({ at: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.audit.entries.countDocuments(filter as never),
      this.audit.entries.countDocuments({ tenantId, at: { $gte: since } }),
      this.audit.entries.distinct('area', { tenantId }),
      this.audit.entries.aggregate<{ _id: Types.ObjectId; name: string }>([
        { $match: { tenantId, userId: { $ne: null } } },
        { $sort: { at: 1 } },
        { $group: { _id: '$userId', name: { $last: '$userName' } } },
        { $sort: { name: 1 } },
      ]),
    ]);
    return {
      total,
      page,
      limit,
      pages: Math.max(1, Math.ceil(total / limit)),
      lastSevenDays: lastWeek,
      retentionDays: AUDIT_RETENTION_DAYS,
      filters: {
        areas: (areas as string[]).map((a) => ({ key: a, label: AREA_LABELS[a] ?? a })).sort((a, b) => a.label.localeCompare(b.label)),
        users: users.map((u) => ({ id: String(u._id), name: u.name })),
      },
      entries: rows.map((e) => ({
        id: String(e._id),
        at: e.at,
        userId: e.userId ? String(e.userId) : null,
        userName: e.userName,
        userRole: e.userRole,
        platformSupport: e.platformSupport,
        area: e.area,
        areaLabel: AREA_LABELS[e.area] ?? e.area,
        summary: e.summary,
        method: e.method,
        route: e.route,
        recordId: e.recordId,
        changes: (e.changes ?? []).map((c) => ({ field: c.field, ...(c.value ? { value: c.value } : {}) })),
      })),
    };
  }
}
