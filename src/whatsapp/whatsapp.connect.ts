import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { IsBoolean, IsMongoId, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { WhatsappConnections, connectionView, embeddedSignupConfig, envStatus, type Owner } from './whatsapp.connections.js';
import { META_ID } from './whatsapp.graph.js';
import { WhatsappInbox } from './whatsapp.inbox.js';
import { WhatsappLinks } from './whatsapp.links.js';
import { WhatsappService } from './whatsapp.service.js';

const ID_MESSAGE = (what: string) => ({ message: `${what} is the number shown by Meta (digits only)` });

/* Secret fields: accessToken, token (Embedded Signup's one-time code) and pin.
 * The audit log keeps an allow-list of fields, and none of these is on it. */
export class ManualConnectDto {
  @Matches(META_ID, ID_MESSAGE('Phone Number ID')) phoneNumberId: string;
  @Matches(META_ID, ID_MESSAGE('WhatsApp Business Account ID')) wabaId: string;
  @IsString() @Matches(/^[A-Za-z0-9._|~+/=-]{20,1000}$/, { message: 'Paste the whole access token, with no spaces' })
  accessToken: string;
}
export class PinDto {
  @Matches(/^\d{6}$/, { message: 'The two-step verification PIN is exactly 6 digits' }) pin: string;
}
class EmbeddedConnectDto {
  /** The exchangeable code Embedded Signup returned. */
  @IsString() @MinLength(10) @MaxLength(2000) token: string;
  @Matches(META_ID, ID_MESSAGE('WhatsApp Business Account ID')) wabaId: string;
  @IsOptional() @Matches(META_ID, ID_MESSAGE('Phone Number ID')) phoneNumberId?: string;
  @IsOptional() @IsBoolean() coexistence?: boolean;
}
class SettingsDto {
  @IsOptional() @IsBoolean() autoApprove?: boolean;
  @IsOptional() @IsBoolean() autoReply?: boolean;
}
class UnmatchedDraftDto {
  @IsOptional() @IsMongoId() clientId?: string;
}

/**
 * A farm's WhatsApp set-up: its own number, templates, linked team numbers,
 * settings and the Unmatched inbox. The owner changes the connection and the
 * settings; managers can see them, link their own number and work the inbox.
 */
@Roles(Role.TenantAdmin, Role.Manager)
@Controller('whatsapp')
export class WhatsappConnectController {
  constructor(
    private readonly wa: WhatsappService,
    private readonly connections: WhatsappConnections,
    private readonly links: WhatsappLinks,
    private readonly inbox: WhatsappInbox,
  ) {}

  private mine(me: AuthUser): Owner {
    return { kind: 'tenant', tenantId: me.tenantId! };
  }

  private async state(me: AuthUser) {
    const c = await this.connections.get(this.mine(me)).lean();
    const env = envStatus();
    return {
      connection: connectionView(c),
      embeddedSignup: embeddedSignupConfig(),
      /** Yes or no only, never the values. */
      server: { webhookReady: env.WHATSAPP_VERIFY_TOKEN && env.WHATSAPP_APP_SECRET, tokenStorageReady: env.TOKEN_ENC_KEY },
      webhookPath: '/whatsapp/webhook',
    };
  }

  @Get('connection')
  async connection(@CurrentUser() me: AuthUser) {
    await this.wa.gate(me);
    return this.state(me);
  }

  /** Phone Number ID, WABA ID and a token, checked with Meta before anything is saved. */
  @Roles(Role.TenantAdmin)
  @Post('connection')
  async connect(@CurrentUser() me: AuthUser, @Body() dto: ManualConnectDto) {
    await this.wa.gate(me);
    await this.connections.connect(this.mine(me), dto, { method: 'manual', userId: me.id });
    return this.state(me);
  }

  @Roles(Role.TenantAdmin)
  @Post('connection/embedded')
  async embedded(@CurrentUser() me: AuthUser, @Body() dto: EmbeddedConnectDto) {
    await this.wa.gate(me);
    await this.connections.connectEmbedded(
      this.mine(me),
      { code: dto.token, wabaId: dto.wabaId, phoneNumberId: dto.phoneNumberId, coexistence: dto.coexistence },
      me.id,
    );
    return this.state(me);
  }

  @Roles(Role.TenantAdmin)
  @Post('connection/register')
  @HttpCode(200)
  async register(@CurrentUser() me: AuthUser, @Body() dto: PinDto) {
    await this.wa.gate(me);
    await this.connections.register(this.mine(me), dto.pin);
    return this.state(me);
  }

  @Roles(Role.TenantAdmin)
  @Post('connection/check')
  @HttpCode(200)
  async check(@CurrentUser() me: AuthUser) {
    await this.wa.gate(me);
    await this.connections.check(this.mine(me));
    return this.state(me);
  }

  @Roles(Role.TenantAdmin)
  @Delete('connection')
  async disconnect(@CurrentUser() me: AuthUser) {
    await this.wa.gate(me);
    await this.connections.disconnect(this.mine(me));
    return this.state(me);
  }

  /* ---------- templates ---------- */

  private async templateState(me: AuthUser, extra: { created?: number; failed?: { name: string; message: string }[] } = {}) {
    const c = await this.connections.get(this.mine(me)).lean();
    return { checkedAt: c?.templatesCheckedAt ?? null, templates: this.connections.templateView(c), ...extra };
  }

  @Get('templates')
  async templates(@CurrentUser() me: AuthUser) {
    await this.wa.gate(me);
    return this.templateState(me);
  }

  /** Creates the missing templates on the farm's WhatsApp account; Meta then reviews them. */
  @Roles(Role.TenantAdmin)
  @Post('templates')
  async createTemplates(@CurrentUser() me: AuthUser) {
    await this.wa.gate(me);
    const { created, failed } = await this.connections.createTemplates(this.mine(me));
    return this.templateState(me, { created, failed });
  }

  @Roles(Role.TenantAdmin)
  @Post('templates/refresh')
  @HttpCode(200)
  async refreshTemplates(@CurrentUser() me: AuthUser) {
    await this.wa.gate(me);
    await this.connections.refreshTemplates(this.mine(me));
    return this.templateState(me);
  }

  /* ---------- link my number ---------- */

  @Get('link')
  async myLink(@CurrentUser() me: AuthUser) {
    await this.wa.gate(me);
    return this.links.myLink(me);
  }

  /** The code is in this answer and nowhere else: only its hash is stored. */
  @Post('link/code')
  async linkCode(@CurrentUser() me: AuthUser) {
    await this.wa.gate(me);
    return this.links.createCode(me);
  }

  @Delete('link')
  async unlink(@CurrentUser() me: AuthUser) {
    await this.wa.gate(me);
    return this.links.unlink(me);
  }

  @Roles(Role.TenantAdmin)
  @Get('team-numbers')
  async team(@CurrentUser() me: AuthUser) {
    await this.wa.gate(me);
    return this.links.team(me.tenantId!);
  }

  @Roles(Role.TenantAdmin)
  @Delete('team-numbers/:id')
  async removeTeamNumber(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.wa.gate(me);
    return this.links.removeTeamNumber(me.tenantId!, id);
  }

  /* ---------- settings ---------- */

  @Get('settings')
  async settings(@CurrentUser() me: AuthUser) {
    await this.wa.gate(me);
    return this.links.settingsView(me.tenantId!);
  }

  @Roles(Role.TenantAdmin)
  @Patch('settings')
  async updateSettings(@CurrentUser() me: AuthUser, @Body() dto: SettingsDto) {
    await this.wa.gate(me);
    return this.links.updateSettings(me, dto);
  }

  /* ---------- unmatched ---------- */

  @Get('unmatched')
  async unmatched(@CurrentUser() me: AuthUser, @Query('state') state = 'open') {
    await this.wa.gate(me);
    if (state !== 'open' && state !== 'closed') throw new BadRequestException('Unknown state');
    return this.inbox.list(me.tenantId!, state);
  }

  @Post('unmatched/:id/draft')
  async toDraft(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UnmatchedDraftDto) {
    await this.wa.gate(me);
    return this.inbox.toDraft(me, id, dto.clientId);
  }

  @Post('unmatched/:id/dismiss')
  @HttpCode(200)
  async dismiss(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.wa.gate(me);
    return this.inbox.dismiss(me, id);
  }

  @Get('unmatched/:id/status')
  async status(@CurrentUser() me: AuthUser, @Param('id') id: string, @Query('clientId') clientId?: string) {
    await this.wa.gate(me);
    if (clientId && !/^[a-f0-9]{24}$/i.test(clientId)) throw new BadRequestException('Unknown client');
    return this.inbox.status(me, id, clientId || undefined);
  }
}
