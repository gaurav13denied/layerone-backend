import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsMongoId,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Types } from 'mongoose';
import { type AuthUser, CurrentUser, Public, Roles } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { DRAFT_STATUSES, type DraftStatus, LINE_ACTIONS, type LineAction, REJECT_REASONS, type RejectReason } from './whatsapp.schemas.js';
import { WhatsappService } from './whatsapp.service.js';
import { checkSignature, verifyTokenMatches } from './whatsapp.signature.js';
import { type WaWebhookPayload, WhatsappWebhookService } from './whatsapp.webhook.js';

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ROWS = 300;

class PasteDto {
  @IsString() @MinLength(1) @MaxLength(8000) text: string;
  /** The client the message came from. Leave out when line one names the client. */
  @IsOptional() @IsMongoId() clientId?: string;
}
class LineDto {
  /** An existing draft line; leave out to add a line. */
  @IsOptional() @IsMongoId() id?: string;
  /** null clears the item. */
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsMongoId() itemId?: string | null;
  @IsOptional() @IsString() @MaxLength(40) variant?: string;
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000) qty?: number;
  @IsOptional() @IsInt() @Min(1) @Max(1000) packOf?: number;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
  @IsOptional() @IsIn(LINE_ACTIONS) action?: LineAction;
  @IsOptional() @IsString() @MaxLength(120) newItemName?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) @MaxLength(40, { each: true }) newItemVariants?: string[];
}
class EditDraftDto {
  @IsOptional() @IsMongoId() clientId?: string;
  @IsOptional() @IsString() @MaxLength(80) ref?: string;
  @IsOptional() @IsIn(['small', 'bulk']) type?: string;
  @IsOptional() @Matches(YMD) dueDate?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => LineDto) lines?: LineDto[];
  @IsOptional() @IsArray() @ArrayMaxSize(200) @IsMongoId({ each: true }) removeLineIds?: string[];
}
class RejectDto {
  @IsIn(REJECT_REASONS) reason: RejectReason;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
}

/**
 * WhatsApp drafts: tagged messages become draft orders that a person edits,
 * approves or rejects. Spec "Who can do what": owner and manager only.
 */
@Roles(Role.TenantAdmin, Role.Manager)
@Controller('whatsapp')
export class WhatsappController {
  constructor(private readonly wa: WhatsappService) {}

  private input(me: AuthUser, dto: PasteDto) {
    return {
      tenantId: me.tenantId!,
      text: dto.text,
      via: 'paste' as const,
      actor: me,
      clientId: dto.clientId ? new Types.ObjectId(dto.clientId) : null,
      clientSource: 'picked' as const,
      receivedAt: new Date(),
    };
  }

  /** KPIs, the farm's tag and the honest connection status. */
  @Get('overview')
  async overview(@CurrentUser() me: AuthUser) {
    await this.wa.gate(me);
    return this.wa.overview(me.tenantId!);
  }

  /** Drafts by status: pending (default, oldest first), approved or rejected (newest first). */
  @Get('drafts')
  async list(@CurrentUser() me: AuthUser, @Query('status') status = 'pending') {
    await this.wa.gate(me);
    if (!(DRAFT_STATUSES as readonly string[]).includes(status)) throw new BadRequestException('Unknown status');
    const sort: Record<string, 1 | -1> = status === 'pending' ? { createdAt: 1 } : { updatedAt: -1 };
    const drafts = await this.wa.drafts
      .find({ tenantId: me.tenantId!, status: status as DraftStatus })
      .sort(sort)
      .limit(MAX_ROWS)
      .lean();
    return this.wa.rows(me.tenantId!, drafts);
  }

  /** The original message above the parsed lines, with duplicate warnings refreshed. */
  @Get('drafts/:id')
  async one(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.wa.gate(me);
    const draft = await this.wa.findDraft(me.tenantId!, id);
    if (draft.status === 'pending') await this.wa.refreshDuplicates(draft);
    return this.wa.detail(me.tenantId!, draft.toObject());
  }

  /** What a pasted message would be read as. Saves nothing. */
  @Post('preview')
  @HttpCode(200)
  async preview(@CurrentUser() me: AuthUser, @Body() dto: PasteDto) {
    await this.wa.gate(me);
    return this.wa.preview(this.input(me, dto));
  }

  /** "Paste a WhatsApp message": the same intake a webhook message goes through. */
  @Post('intake')
  async intake(@CurrentUser() me: AuthUser, @Body() dto: PasteDto) {
    await this.wa.gate(me);
    return this.wa.intake(this.input(me, dto));
  }

  @Patch('drafts/:id')
  async edit(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: EditDraftDto) {
    await this.wa.gate(me);
    return this.wa.edit(me, id, dto);
  }

  /** Makes the real order (or adds the lines for #ADD) and prepares the confirmation message. */
  @Post('drafts/:id/approve')
  async approve(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.wa.gate(me);
    return this.wa.approve(me, id);
  }

  @Post('drafts/:id/reject')
  async reject(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: RejectDto) {
    await this.wa.gate(me);
    return this.wa.reject(me, id, dto.reason, dto.note ?? '');
  }

  /** "Send via API": a person's tap. Free text inside the 24-hour window, the approved template outside it. */
  @Post('messages/:id/send')
  @HttpCode(200)
  async send(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.wa.gate(me);
    return this.wa.sendViaApi(me, id);
  }

  /** The person's tap after sending a prepared message from their own WhatsApp. */
  @Post('messages/:id/mark-sent')
  async markSent(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.wa.gate(me);
    return this.wa.markSent(me, id);
  }
}

/**
 * Meta's WhatsApp Cloud API webhook: one endpoint for every farm and for the
 * shared LayerOne number.
 *
 * Inert until the platform owner sets WHATSAPP_VERIFY_TOKEN and
 * WHATSAPP_APP_SECRET (the Meta app's secret). Without the secret every POST is
 * refused: the signature check cannot be switched off.
 */
@Public()
// Meta posts for every farm from a few addresses; unsigned calls stop at the signature check.
@SkipThrottle({ client: true, peer: true })
@Controller('whatsapp/webhook')
export class WhatsappWebhookController {
  constructor(private readonly webhook: WhatsappWebhookService) {}

  /** Meta's one-time verification: echo hub.challenge when hub.verify_token is ours. */
  @Get()
  verify(
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') token: string,
    @Query('hub.challenge') challenge: string,
  ) {
    if (mode !== 'subscribe' || !verifyTokenMatches(token, process.env.WHATSAPP_VERIFY_TOKEN)) {
      throw new ForbiddenException('Webhook verification failed');
    }
    return String(challenge ?? '');
  }

  @Post()
  @HttpCode(200)
  async receive(@Req() req: { rawBody?: Buffer; headers: Record<string, string | string[] | undefined> }, @Body() body: WaWebhookPayload) {
    if (!process.env.WHATSAPP_APP_SECRET) throw new ForbiddenException('WhatsApp webhook is not configured');
    // The signature is over the exact bytes Meta sent, so the app must be created with
    // `rawBody: true` (NestFactory.create(AppModule, { rawBody: true })). Without it there is
    // nothing safe to verify against, and the call is refused rather than trusted.
    if (!Buffer.isBuffer(req.rawBody)) {
      throw new ServiceUnavailableException('WhatsApp webhook needs the raw request body (rawBody: true)');
    }
    const header = req.headers['x-hub-signature-256'];
    const check = checkSignature(req.rawBody, Array.isArray(header) ? header[0] : header, process.env.WHATSAPP_APP_SECRET);
    if (check !== 'ok') throw new ForbiddenException('Webhook signature check failed');
    return this.webhook.handle(body);
  }
}
