import { Body, Controller, Delete, Get, HttpCode, NotFoundException, Param, Patch, Post } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { IsBoolean } from 'class-validator';
import { Model, Types, isValidObjectId } from 'mongoose';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { Tenant } from '../schemas/index.js';
import { ManualConnectDto, PinDto } from './whatsapp.connect.js';
import { WhatsappConnections, connectionView, embeddedSignupConfig, envStatus, type Owner } from './whatsapp.connections.js';
import { graphUrl, graphVersion, DEFAULT_GRAPH_URL } from './whatsapp.graph.js';
import { WhatsappLinks } from './whatsapp.links.js';
import { WhatsappConnection } from './whatsapp.platform.schemas.js';

class PlatformSettingsDto {
  @IsBoolean() helpReplies: boolean;
}

const PLATFORM: Owner = { kind: 'platform' };

/** The platform owner's WhatsApp page: the shared number and every farm's connection. */
@Roles(Role.SuperAdmin)
@Controller('admin/whatsapp')
export class WhatsappAdminController {
  constructor(
    private readonly connections: WhatsappConnections,
    private readonly links: WhatsappLinks,
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
    @InjectModel(WhatsappConnection.name) private readonly numbers: Model<WhatsappConnection>,
  ) {}

  private async state() {
    const [platform, tenants, farmNumbers, linkCounts] = await Promise.all([
      this.connections.platform(),
      this.tenants.find().sort({ name: 1 }).select('name status modules').lean(),
      this.numbers.find({ kind: 'tenant' }).lean(),
      this.links.links.aggregate<{ _id: Types.ObjectId; n: number }>([{ $group: { _id: '$tenantId', n: { $sum: 1 } } }]),
    ]);
    const byTenant = new Map(farmNumbers.map((c) => [String(c.tenantId), c]));
    const linked = new Map(linkCounts.map((l) => [String(l._id), l.n]));
    return {
      platform: connectionView(platform),
      /** Which server settings exist. Never their values. */
      env: envStatus(),
      embeddedSignupReady: embeddedSignupConfig().available,
      graph: { version: graphVersion(), isDefault: graphUrl() === DEFAULT_GRAPH_URL },
      webhookPath: '/whatsapp/webhook',
      farms: tenants.map((t) => ({
        tenantId: String(t._id),
        name: t.name,
        status: t.status,
        moduleOn: t.modules.includes('whatsapp'),
        linkedNumbers: linked.get(String(t._id)) ?? 0,
        connection: connectionView(byTenant.get(String(t._id)) ?? null),
      })),
    };
  }

  private async farm(tenantId: string): Promise<Owner> {
    const found = isValidObjectId(tenantId) ? await this.tenants.exists({ _id: tenantId }) : null;
    if (!found) throw new NotFoundException('Farm not found');
    return { kind: 'tenant', tenantId: new Types.ObjectId(tenantId) };
  }

  @Get()
  overview() {
    return this.state();
  }

  @Post('platform')
  async connectPlatform(@CurrentUser() me: AuthUser, @Body() dto: ManualConnectDto) {
    await this.connections.connect(PLATFORM, dto, { method: 'manual', userId: me.id });
    return this.state();
  }

  @Post('platform/register')
  @HttpCode(200)
  async registerPlatform(@Body() dto: PinDto) {
    await this.connections.register(PLATFORM, dto.pin);
    return this.state();
  }

  @Post('platform/check')
  @HttpCode(200)
  async checkPlatform() {
    await this.connections.check(PLATFORM);
    return this.state();
  }

  @Patch('platform')
  async platformSettings(@Body() dto: PlatformSettingsDto) {
    const res = await this.numbers.updateOne({ kind: 'platform' }, { $set: { helpReplies: dto.helpReplies } });
    if (!res.matchedCount) throw new NotFoundException('No WhatsApp number is connected');
    return this.state();
  }

  @Delete('platform')
  async disconnectPlatform() {
    await this.connections.disconnect(PLATFORM);
    return this.state();
  }

  /* The parameter is named tenantId so the audit log files the change under that farm. */

  @Post('farms/:tenantId')
  async connectFarm(@CurrentUser() me: AuthUser, @Param('tenantId') tenantId: string, @Body() dto: ManualConnectDto) {
    await this.connections.connect(await this.farm(tenantId), dto, { method: 'manual', userId: me.id });
    return this.state();
  }

  @Post('farms/:tenantId/register')
  @HttpCode(200)
  async registerFarm(@Param('tenantId') tenantId: string, @Body() dto: PinDto) {
    await this.connections.register(await this.farm(tenantId), dto.pin);
    return this.state();
  }

  @Post('farms/:tenantId/check')
  @HttpCode(200)
  async checkFarm(@Param('tenantId') tenantId: string) {
    await this.connections.check(await this.farm(tenantId));
    return this.state();
  }

  @Delete('farms/:tenantId')
  async disconnectFarm(@Param('tenantId') tenantId: string) {
    await this.connections.disconnect(await this.farm(tenantId));
    return this.state();
  }
}
