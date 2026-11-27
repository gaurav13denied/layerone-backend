import { Body, Controller, Get, NotFoundException, Param, Patch, Post } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import {
  IsArray,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Model, isValidObjectId } from 'mongoose';
import { AuthService } from '../auth/auth.js';
import { Roles } from '../common/auth.guard.js';
import { MODULES, Role, normalizeModules } from '../common/constants.js';
import { Lead, Tenant, User } from '../schemas/index.js';

class CreateTenantDto {
  @IsString() @MinLength(2) @MaxLength(80) farmName: string;
  @IsString() @MinLength(2) @MaxLength(80) name: string;
  @IsEmail() email: string;
  @IsString() @MinLength(8) @MaxLength(72) password: string;
  @IsOptional() @IsArray() @IsString({ each: true }) modules?: string[];
}

class UpdateTenantDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(80) name?: string;
  @IsOptional() @IsIn(['active', 'suspended']) status?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) modules?: string[];
  @IsOptional() @IsIn(['trial', 'starter', 'growth', 'pro']) plan?: string;
}

/** Platform owner's back office: farms, their modules, and website leads. */
@Roles(Role.SuperAdmin)
@Controller('admin')
export class AdminController {
  constructor(
    private readonly auth: AuthService,
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Lead.name) private readonly leads: Model<Lead>,
  ) {}

  @Get('modules')
  modules() {
    return MODULES;
  }

  @Get('overview')
  async overview() {
    const [tenants, active, users, leads, newLeads] = await Promise.all([
      this.tenants.countDocuments(),
      this.tenants.countDocuments({ status: 'active' }),
      this.users.countDocuments({ role: { $ne: Role.SuperAdmin } }),
      this.leads.countDocuments(),
      this.leads.countDocuments({ status: 'new' }),
    ]);
    return { tenants, active, suspended: tenants - active, users, leads, newLeads };
  }

  @Get('tenants')
  async list() {
    const [tenants, counts, admins] = await Promise.all([
      this.tenants.find().sort({ createdAt: -1 }).lean(),
      this.users.aggregate<{ _id: unknown; n: number }>([
        { $match: { tenantId: { $ne: null } } },
        { $group: { _id: '$tenantId', n: { $sum: 1 } } },
      ]),
      this.users.find({ role: Role.TenantAdmin }).sort({ createdAt: 1 }).lean(),
    ]);
    const userCount = new Map(counts.map((c) => [String(c._id), c.n]));
    return tenants.map((t) => {
      const admin = admins.find((a) => String(a.tenantId) === String(t._id));
      return {
        id: String(t._id),
        name: t.name,
        slug: t.slug,
        status: t.status,
        modules: t.modules,
        subscription: t.subscription,
        createdAt: t.createdAt,
        users: userCount.get(String(t._id)) ?? 0,
        admin: admin ? { name: admin.name, email: admin.email } : null,
      };
    });
  }

  @Post('tenants')
  async create(@Body() dto: CreateTenantDto) {
    const { tenant } = await this.auth.createTenantWithAdmin({
      ...dto,
      modules: dto.modules ? normalizeModules(dto.modules) : undefined,
    });
    return { id: String(tenant._id) };
  }

  @Patch('tenants/:id')
  async update(@Param('id') id: string, @Body() dto: UpdateTenantDto) {
    const tenant = isValidObjectId(id) ? await this.tenants.findById(id) : null;
    if (!tenant) throw new NotFoundException('Farm not found');
    if (dto.name) tenant.name = dto.name.trim();
    if (dto.status) tenant.status = dto.status;
    if (dto.modules) tenant.modules = normalizeModules(dto.modules);
    if (dto.plan) {
      tenant.subscription.plan = dto.plan;
      tenant.subscription.status = dto.plan === 'trial' ? 'trialing' : 'active';
    }
    await tenant.save();
    return { ok: true, modules: tenant.modules, status: tenant.status };
  }

  @Get('leads')
  listLeads() {
    return this.leads.find().sort({ createdAt: -1 }).limit(200).lean();
  }
}
