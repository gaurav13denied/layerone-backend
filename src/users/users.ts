import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
} from 'class-validator';
import { Model, isValidObjectId } from 'mongoose';
import { AccountService } from '../auth/account.js';
import { AuthService } from '../auth/auth.js';
import { TokenService } from '../auth/tokens.js';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { Role, TENANT_ROLES } from '../common/constants.js';
import { User } from '../schemas/index.js';

class CreateUserDto {
  @IsString() @MinLength(2) @MaxLength(80) name: string;
  @IsEmail() email: string;
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
  @IsIn(TENANT_ROLES) role: Role;
  @IsString() @MinLength(8) @MaxLength(72) password: string;
}

class InviteUserDto {
  @IsString() @MinLength(2) @MaxLength(80) name: string;
  @IsEmail() email: string;
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
  @IsIn(TENANT_ROLES) role: Role;
}

class UpdateUserDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(80) name?: string;
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
  @IsOptional() @IsIn(TENANT_ROLES) role?: Role;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsString() @MinLength(8) @MaxLength(72) password?: string;
}

/** A farm's own team. Every query is scoped to the caller's tenant. */
@Roles(Role.TenantAdmin)
@Controller('users')
export class UsersController {
  constructor(
    private readonly auth: AuthService,
    private readonly account: AccountService,
    private readonly tokens: TokenService,
    @InjectModel(User.name) private readonly users: Model<User>,
  ) {}

  private view(u: User & { _id: unknown }, invites?: Map<string, Date>) {
    return {
      id: String(u._id),
      name: u.name,
      email: u.email,
      phone: u.phone ?? '',
      role: u.role,
      active: u.active,
      lastLoginAt: u.lastLoginAt ?? null,
      createdAt: u.createdAt,
      emailVerified: !!u.emailVerifiedAt,
      invitePending: !!u.invitePending,
      /** null while invitePending means the invitation has run out. */
      inviteExpiresAt: invites?.get(String(u._id)) ?? null,
    };
  }

  private async own(me: AuthUser, id: string) {
    const user = isValidObjectId(id)
      ? await this.users.findOne({ _id: id, tenantId: me.tenantId })
      : null;
    if (!user) throw new NotFoundException('Team member not found');
    return user;
  }

  /** A farm must always keep at least one active admin who can actually sign in. */
  private async assertNotLastAdmin(me: AuthUser, id: string) {
    const others = await this.users.countDocuments({
      tenantId: me.tenantId,
      role: Role.TenantAdmin,
      active: true,
      invitePending: { $ne: true },
      _id: { $ne: id },
    });
    if (!others) throw new BadRequestException('A farm needs at least one active admin');
  }

  @Get()
  async list(@CurrentUser() me: AuthUser) {
    const users = await this.users.find({ tenantId: me.tenantId }).sort({ createdAt: 1 }).lean();
    const invites = await this.tokens.liveInvites(me.tenantId);
    return users.map((u) => this.view(u, invites));
  }

  /** Invites someone to choose their own password. The link comes back only if it was not emailed. */
  @Post('invite')
  invite(@CurrentUser() me: AuthUser, @Body() dto: InviteUserDto) {
    return this.account.invite(me, dto);
  }

  @Post(':id/invite/resend')
  async resendInvite(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    return this.account.resendInvite(me, await this.own(me, id));
  }

  @Delete(':id/invite')
  async revokeInvite(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await this.account.revokeInvite(await this.own(me, id));
    return { ok: true };
  }

  @Post()
  async create(@CurrentUser() me: AuthUser, @Body() dto: CreateUserDto) {
    const email = dto.email.toLowerCase().trim();
    if (await this.users.exists({ email })) {
      throw new ConflictException('Someone already uses this email');
    }
    const user = await this.users.create({
      tenantId: me.tenantId,
      name: dto.name.trim(),
      email,
      phone: dto.phone,
      role: dto.role,
      passwordHash: await this.auth.hash(dto.password),
    });
    return this.view(user.toObject());
  }

  @Patch(':id')
  async update(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UpdateUserDto) {
    const user = await this.own(me, id);
    const losesAdmin =
      user.role === Role.TenantAdmin &&
      !user.invitePending &&
      ((dto.role && dto.role !== Role.TenantAdmin) || dto.active === false);
    if (losesAdmin) await this.assertNotLastAdmin(me, id);
    if (dto.name) user.name = dto.name.trim();
    if (dto.phone !== undefined) user.phone = dto.phone;
    if (dto.role) user.role = dto.role;
    if (dto.active !== undefined) user.active = dto.active;
    // setting a password or deactivating ends the person's sessions
    const signOut = !!dto.password || dto.active === false;
    if (signOut) user.tokenVersion = (user.tokenVersion ?? 0) + 1;
    if (dto.password) {
      user.passwordHash = await this.auth.hash(dto.password);
      user.invitePending = false;
    }
    await user.save();
    // and no earlier link may undo it
    if (signOut) await this.tokens.revoke(user._id, ['reset', 'invite']);
    return this.view(user.toObject(), await this.tokens.liveInvites(me.tenantId));
  }

  @Delete(':id')
  async remove(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    if (id === me.id) throw new BadRequestException('You cannot remove yourself');
    const user = await this.own(me, id);
    if (user.role === Role.TenantAdmin && !user.invitePending) await this.assertNotLastAdmin(me, id);
    await user.deleteOne();
    await this.tokens.revoke(user._id, ['invite', 'reset', 'verify']);
    return { ok: true };
  }
}
