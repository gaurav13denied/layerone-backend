import { BadRequestException, Controller, ForbiddenException, Get, Header, Param, Query, Res } from '@nestjs/common';
import { IsIn, IsOptional, Matches } from 'class-validator';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { tableCsv } from './reports.calc.js';
import { REPORTS, REPORT_NAMES, type ReportName, ReportsService } from './reports.service.js';
import { ReportsShareService } from './reports.share.js';

/* Spec "Who can do what", Reports row: owner, manager and accountant edit,
 * operator views, packer has no access. Reports change no records, so "edit"
 * here means taking data out of the app: the CSV export and the documents
 * shared with a client. An operator reads every report on screen only. */
const VIEW = [Role.TenantAdmin, Role.Manager, Role.Accountant, Role.Operator];
const EDIT = [Role.TenantAdmin, Role.Manager, Role.Accountant];

const YMD = /^\d{4}-\d{2}-\d{2}$/;

class ReportQuery {
  @IsOptional() @Matches(YMD, { message: 'from must be a date like 2026-11-27' }) from?: string;
  @IsOptional() @Matches(YMD, { message: 'to must be a date like 2026-11-27' }) to?: string;
  /** Weekly digest only: any day of the week wanted. */
  @IsOptional() @Matches(YMD, { message: 'week must be a date like 2026-11-23' }) week?: string;
  @IsOptional() @IsIn(['json', 'csv']) format?: string;
}
class ScopeQuery {
  @IsOptional() @IsIn(['open', 'all']) scope?: string;
}
class MonthQuery {
  @IsOptional() @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, { message: 'month must look like 2026-11' }) month?: string;
}

interface Reply {
  setHeader(name: string, value: string): unknown;
}

/** Internal reports and client-shareable documents. Module key: reports. */
@Roles(...VIEW)
@Controller('reports')
export class ReportsController {
  constructor(
    private readonly reports: ReportsService,
    private readonly share: ReportsShareService,
  ) {}

  private gate(me: AuthUser, roles?: Role[]) {
    return this.reports.core.gate(me, 'reports', roles);
  }

  /** What this farm and this person can open: the report list with what is switched off, and the share documents. */
  @Get()
  async index(@CurrentUser() me: AuthUser) {
    await this.gate(me);
    const on = await this.reports.modules(me.tenantId!);
    const canShare = EDIT.includes(me.role);
    return {
      today: this.reports.today(),
      canExport: canShare,
      canShare,
      reports: REPORT_NAMES.map((key) => {
        const missing = REPORTS[key].modules.find((m) => !on.has(m));
        return { key, name: REPORTS[key].name, available: !missing, module: missing ?? null };
      }),
    };
  }

  /* ---------- documents shared with a client ---------- */

  @Roles(...EDIT)
  @Get('share')
  async shareOptions(@CurrentUser() me: AuthUser) {
    await this.gate(me, EDIT);
    return this.share.options(me);
  }

  @Roles(...EDIT)
  @Get('share/clients/:id')
  async shareClient(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.gate(me, EDIT);
    return this.share.clientOptions(me, id);
  }

  /** Order status per item. Never any prices. */
  @Roles(...EDIT)
  @Get('share/orders/:id')
  async orderStatus(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.gate(me, EDIT);
    return (await this.share.orderStatus(me, id)).view;
  }

  @Roles(...EDIT)
  @Get('share/orders/:id/print')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async orderStatusPrint(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.gate(me, EDIT);
    return (await this.share.orderStatus(me, id)).html();
  }

  /** One client's items across orders. scope=open (default) or all. */
  @Roles(...EDIT)
  @Get('share/clients/:id/items')
  async itemsStatus(@CurrentUser() me: AuthUser, @Param('id') id: string, @Query() q: ScopeQuery) {
    await this.gate(me, EDIT);
    return (await this.share.itemsStatus(me, id, q.scope)).view;
  }

  @Roles(...EDIT)
  @Get('share/clients/:id/items/print')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async itemsStatusPrint(@CurrentUser() me: AuthUser, @Param('id') id: string, @Query() q: ScopeQuery) {
    await this.gate(me, EDIT);
    return (await this.share.itemsStatus(me, id, q.scope)).html();
  }

  /** Orders placed, pieces delivered, bills raised and paid in one month (default: this month). */
  @Roles(...EDIT)
  @Get('share/clients/:id/monthly')
  async monthly(@CurrentUser() me: AuthUser, @Param('id') id: string, @Query() q: MonthQuery) {
    await this.gate(me, EDIT);
    return (await this.share.monthly(me, id, q.month)).view;
  }

  @Roles(...EDIT)
  @Get('share/clients/:id/monthly/print')
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  async monthlyPrint(@CurrentUser() me: AuthUser, @Param('id') id: string, @Query() q: MonthQuery) {
    await this.gate(me, EDIT);
    return (await this.share.monthly(me, id, q.month)).html();
  }

  /* ---------- the nine internal reports ---------- */

  /**
   * GET /reports/<name>?from&to (digest: ?week). Default range: the last 30
   * days; days are cut in Asia/Kolkata. `?format=csv` answers with the
   * report's table as a CSV file instead (owner, manager and accountant).
   */
  @Get(':name')
  async report(@CurrentUser() me: AuthUser, @Param('name') name: string, @Query() q: ReportQuery, @Res({ passthrough: true }) res: Reply) {
    await this.gate(me);
    if (!REPORT_NAMES.includes(name as ReportName)) throw new BadRequestException(`Unknown report. Use one of: ${REPORT_NAMES.join(', ')}`);
    const csv = q.format === 'csv';
    if (csv && !EDIT.includes(me.role)) throw new ForbiddenException('You can view reports but not export them');
    const result = await this.reports.run(me.tenantId!, name as ReportName, q);
    if (!csv) return result;
    if (!result.available) throw new ForbiddenException(result.reason);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}-${result.range.from}-to-${result.range.to}.csv"`);
    res.setHeader('Cache-Control', 'no-store');
    return tableCsv(result.table);
  }
}
