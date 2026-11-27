import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsMongoId,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { BAD_REASONS } from '../orders/orders.schemas.js';
import { IdleService } from './plan.idle.service.js';
import { PrintingService } from './plan.printing.js';
import { FAILURE_REASONS, JOB_RESULTS } from './plan.schemas.js';
import { PlanService } from './plan.service.js';
import { PlanSummaryService } from './plan.summary.js';

/* Spec "Who can do what":
 *   Weekly plan, and item profiles (Printers & capacity): owner and manager edit, operator views.
 *   Printing and harvest: owner, manager and operator edit.
 * Packers and accountants have neither. */
const VIEW = [Role.TenantAdmin, Role.Manager, Role.Operator];
const EDIT = [Role.TenantAdmin, Role.Manager];

class GenerateDto {
  @IsOptional() @Matches(/^\d{4}-\d{2}-\d{2}$/) week?: string;
}
class RowDto {
  @IsOptional() @IsMongoId() printerId?: string;
  @IsOptional() @IsBoolean() locked?: boolean;
  @IsOptional() @IsInt() @Min(1) @Max(500) plates?: number;
}
class FilamentLineDto {
  @IsOptional() @IsString() @MaxLength(40) material?: string;
  @IsOptional() @IsString() @MaxLength(40) brand?: string;
  @IsOptional() @IsString() @MaxLength(40) colour?: string;
}
class ColourDto {
  @IsOptional() @IsString() @MaxLength(40) material?: string;
  @IsOptional() @IsString() @MaxLength(40) brand?: string;
  @IsString() @MinLength(1) @MaxLength(40) colour: string;
  @IsNumber() @Min(0) @Max(100000) grams: number;
}
class ProfileDto {
  @IsMongoId() itemId: string;
  @IsOptional() @IsString() @MaxLength(60) variant?: string;
  @IsInt() @Min(1) @Max(10000) piecesPerPlate: number;
  @IsInt() @Min(1) @Max(100000) minutesPerPlate: number;
  @IsOptional() @IsNumber() @Min(0) @Max(100000) gramsPerPiece?: number;
  @IsOptional() @ValidateNested() @Type(() => FilamentLineDto) filamentLine?: FilamentLineDto;
  @IsOptional() @IsArray() @ArrayMaxSize(16) @ValidateNested({ each: true }) @Type(() => ColourDto) multiColour?: ColourDto[];
  @IsOptional() @IsBoolean() needsAMS?: boolean;
  @IsOptional() @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) @MaxLength(60, { each: true }) allowedModels?: string[];
}
class EarliestQuery {
  @IsMongoId() itemId: string;
  @IsOptional() @IsString() @MaxLength(60) variant?: string;
  @Type(() => Number) @IsInt() @Min(1) @Max(1000000) qty: number;
}
class LinkDto {
  @IsString() @MinLength(1) @MaxLength(200) jobName: string;
  @IsMongoId() itemId: string;
  @IsOptional() @IsString() @MaxLength(60) variant?: string;
  @IsInt() @Min(1) @Max(10000) piecesPerPlate: number;
}
class HarvestDto {
  @IsInt() @Min(0) @Max(100000) good: number;
  @IsOptional() @IsInt() @Min(0) @Max(100000) bad?: number;
  @IsOptional() @IsIn(BAD_REASONS as unknown as string[]) badReason?: string;
  @IsOptional() @IsMongoId() orderLineId?: string;
}
class FailureDto {
  @IsIn(['', ...FAILURE_REASONS]) reason: string;
}
class ResultDto {
  @IsIn(['done', 'failed']) result: 'done' | 'failed';
  @IsOptional() @IsInt() @Min(0) @Max(100) stoppedAtPct?: number;
}
class IdleQuery {
  @IsOptional() @IsMongoId() printerId?: string;
}
class JobsQuery {
  @IsOptional() @IsIn(JOB_RESULTS as unknown as string[]) result?: string;
  @IsOptional() @IsString() printerId?: string;
  @IsOptional() @IsIn(['1']) newFileName?: string;
  @IsOptional() @IsString() @MaxLength(80) q?: string;
}

/** Weekly plan and item print profiles. Module key: plan. */
@Roles(...VIEW)
@Controller('plan')
export class PlanController {
  constructor(
    private readonly plan: PlanService,
    private readonly summary: PlanSummaryService,
  ) {}

  /** Everything the Weekly plan screen needs for one week (default: this week). */
  @Get()
  async overview(@CurrentUser() me: AuthUser, @Query('week') week?: string) {
    await this.plan.core.gate(me, 'plan');
    return { ...(await this.plan.overview(me.tenantId!, week)), canEdit: EDIT.includes(me.role) };
  }

  @Get('summary')
  async dashboard(@CurrentUser() me: AuthUser) {
    await this.plan.core.gate(me, 'plan');
    return this.summary.forTenant(me.tenantId!);
  }

  /** Generate (or re-plan): makes a draft that keeps locked rows. */
  @Post('generate')
  async generate(@CurrentUser() me: AuthUser, @Body() dto: GenerateDto) {
    await this.plan.core.gate(me, 'plan', EDIT);
    const made = await this.plan.generate(me.tenantId!, me.id, dto.week);
    return { id: made.id, rows: made.rows.length, notFit: made.notFit.length, atRisk: made.atRisk.length, capacityUsedPct: made.capacityUsedPct };
  }

  @Post('weeks/:id/publish')
  async publish(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.plan.core.gate(me, 'plan', EDIT);
    return this.plan.publish(me.tenantId!, me.id, id);
  }

  @Delete('weeks/:id')
  async discard(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.plan.core.gate(me, 'plan', EDIT);
    await this.plan.discardDraft(me.tenantId!, id);
    return { ok: true };
  }

  @Patch('rows/:id')
  async updateRow(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: RowDto) {
    await this.plan.core.gate(me, 'plan', EDIT);
    return this.plan.updateRow(me.tenantId!, id, dto);
  }

  /** The earliest date the farm can deliver a new order of this item and quantity. */
  @Get('earliest-delivery')
  async earliest(@CurrentUser() me: AuthUser, @Query() q: EarliestQuery) {
    await this.plan.core.gate(me, 'plan');
    return this.plan.earliest(me.tenantId!, q.itemId, q.variant ?? '', q.qty);
  }

  @Get('profiles')
  async profiles(@CurrentUser() me: AuthUser) {
    await this.plan.core.gate(me, 'plan');
    return { ...(await this.plan.profileList(me.tenantId!)), canEdit: EDIT.includes(me.role) };
  }

  /** Create or change the profile of one item and variant. */
  @Put('profiles')
  async saveProfile(@CurrentUser() me: AuthUser, @Body() dto: ProfileDto) {
    await this.plan.core.gate(me, 'plan', EDIT);
    return this.plan.saveProfile(me.tenantId!, dto);
  }
}

/** Job log, file names, harvest and the weekly review. Module key: printing. */
@Roles(...VIEW)
@Controller('printing')
export class PrintingController {
  constructor(
    private readonly printing: PrintingService,
    private readonly plan: PlanService,
    private readonly idle: IdleService,
  ) {}

  /** The newest observed idle periods (inside working hours), optionally of one printer. */
  @Get('idle')
  async idlePeriods(@CurrentUser() me: AuthUser, @Query() q: IdleQuery) {
    await this.plan.core.gate(me, 'printing');
    return this.idle.recent(me.tenantId!, q.printerId ? this.plan.oid(q.printerId) : undefined);
  }

  @Get('jobs')
  async jobs(@CurrentUser() me: AuthUser, @Query() q: JobsQuery) {
    await this.plan.core.gate(me, 'printing');
    return this.printing.jobLog(me.tenantId!, { ...q });
  }

  @Get('file-names')
  async fileNames(@CurrentUser() me: AuthUser) {
    await this.plan.core.gate(me, 'printing');
    return this.printing.fileNames(me.tenantId!);
  }

  @Post('job-links')
  async link(@CurrentUser() me: AuthUser, @Body() dto: LinkDto) {
    await this.plan.core.gate(me, 'printing');
    return this.printing.saveLink(me.tenantId!, me.id, dto);
  }

  @Get('harvest')
  async harvest(@CurrentUser() me: AuthUser) {
    await this.plan.core.gate(me, 'printing');
    return this.printing.harvestBoard(me.tenantId!);
  }

  @Post('jobs/:id/harvest')
  async confirm(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: HarvestDto) {
    await this.plan.core.gate(me, 'printing');
    return this.printing.confirmHarvest(me.tenantId!, me.id, id, dto);
  }

  @Post('jobs/:id/failure')
  async failure(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: FailureDto) {
    await this.plan.core.gate(me, 'printing');
    return this.printing.setFailureReason(me.tenantId!, id, dto.reason);
  }

  @Post('jobs/:id/result')
  async result(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: ResultDto) {
    await this.plan.core.gate(me, 'printing');
    return this.printing.setResult(me.tenantId!, id, dto.result, dto.stoppedAtPct);
  }

  @Get('review')
  async review(@CurrentUser() me: AuthUser) {
    await this.plan.core.gate(me, 'printing');
    return this.printing.review(me.tenantId!);
  }

  @Post('review/done')
  async reviewDone(@CurrentUser() me: AuthUser) {
    await this.plan.core.gate(me, 'printing');
    return this.printing.reviewDone(me.tenantId!, me.id);
  }
}
