import {
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { IsIn, IsOptional } from 'class-validator';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { OrdersCore } from '../orders/orders.core.js';
import { IMPORT_KINDS, type ImportKind, KINDS, templateCsv, templateXlsx } from './importer.columns.js';
import { type DuplicateChoice, ImporterService } from './importer.service.js';
import { MAX_DATA_ROWS, MAX_IMPORT_BYTES } from './importer.sheet.js';

class TemplateQuery {
  @IsOptional() @IsIn(['xlsx', 'csv']) format?: 'xlsx' | 'csv';
}
class CommitDto {
  /** What to do with a client or item that is already there. Orders are never added twice. */
  @IsOptional() @IsIn(['skip', 'update']) duplicates?: DuplicateChoice;
}

interface Upload {
  buffer: Buffer;
  originalname: string;
}
const upload = () => FileInterceptor('file', { limits: { fileSize: MAX_IMPORT_BYTES, files: 1, fields: 5, fieldSize: 1000 } });
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/**
 * Excel / CSV import of clients, items and open orders (spec: "Import").
 * Owner and manager: the roles that may type these records.
 */
@Roles(Role.TenantAdmin, Role.Manager)
@Controller('import')
export class ImporterController {
  constructor(
    private readonly importer: ImporterService,
    private readonly core: OrdersCore,
  ) {}

  /** Checks the kind exists and the farm has the module it belongs to. */
  private async kind(me: AuthUser, kind: string): Promise<ImportKind> {
    if (!(IMPORT_KINDS as readonly string[]).includes(kind)) throw new NotFoundException('Nothing to import by that name');
    const key = kind as ImportKind;
    await this.core.gate(me, KINDS[key].module);
    return key;
  }

  @Get()
  async index(@CurrentUser() me: AuthUser) {
    const tenant = await this.core.tenants.findById(me.tenantId).select('modules').lean();
    const on = new Set(tenant?.modules ?? []);
    return {
      maxRows: MAX_DATA_ROWS,
      maxBytes: MAX_IMPORT_BYTES,
      kinds: IMPORT_KINDS.map((k) => ({
        key: k,
        label: KINDS[k].label,
        about: KINDS[k].about,
        available: on.has(KINDS[k].module),
        columns: KINDS[k].columns.map((c) => ({ label: c.label, required: !!c.required, note: c.note, example: c.example })),
      })),
    };
  }

  @Get(':kind/template')
  async template(@CurrentUser() me: AuthUser, @Param('kind') kind: string, @Query() q: TemplateQuery) {
    const key = await this.kind(me, kind);
    const csv = q.format === 'csv';
    const body = csv ? Buffer.from(templateCsv(KINDS[key]), 'utf8') : await templateXlsx(KINDS[key]);
    return new StreamableFile(body, {
      type: csv ? 'text/csv; charset=utf-8' : XLSX,
      disposition: `attachment; filename="layerone-${key}-template.${csv ? 'csv' : 'xlsx'}"`,
      length: body.length,
    });
  }

  /** Reads and checks the file. Writes nothing. */
  @Post(':kind/preview')
  @UseInterceptors(upload())
  async preview(@CurrentUser() me: AuthUser, @Param('kind') kind: string, @UploadedFile() file: Upload | undefined) {
    return this.importer.preview(me, await this.kind(me, kind), file);
  }

  /** Reads the file again and writes what is valid. Safe to send twice. */
  @Post(':kind/commit')
  @UseInterceptors(upload())
  async commit(@CurrentUser() me: AuthUser, @Param('kind') kind: string, @UploadedFile() file: Upload | undefined, @Body() dto: CommitDto) {
    return this.importer.commit(me, await this.kind(me, kind), file, dto.duplicates ?? 'skip');
  }
}
