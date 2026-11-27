import {
  Body,
  ConflictException,
  Controller,
  Get,
  Injectable,
  Post,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import bcrypt from 'bcryptjs';
import { IsEmail, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Model } from 'mongoose';
import { type AuthUser, CurrentUser, Public } from '../common/auth.guard.js';
import { MODULE_KEYS, Role } from '../common/constants.js';
import { Tenant, User } from '../schemas/index.js';

export class LoginDto {
  @IsEmail() email: string;
  @IsString() @MinLength(1) password: string;
}

export class RegisterDto {
  @IsString() @MinLength(2) @MaxLength(80) farmName: string;
  @IsString() @MinLength(2) @MaxLength(80) name: string;
  @IsEmail() email: string;
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
  @IsString() @MinLength(8) @MaxLength(72) password: string;
}

const TRIAL_DAYS = 14;

@Injectable()
export class AuthService {
  constructor(
    private readonly jwt: JwtService,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
  ) {}

  hash(password: string) {
    return bcrypt.hash(password, 10);
  }

  async uniqueSlug(name: string) {
    const base =
      name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'farm';
    let slug = base;
    for (let i = 2; await this.tenants.exists({ slug }); i++) slug = `${base}-${i}`;
    return slug;
  }

  /** Creates a farm with its first admin. Used by sign-up and by the super admin. */
  async createTenantWithAdmin(input: {
    farmName: string;
    name: string;
    email: string;
    phone?: string;
    password: string;
    modules?: string[];
  }) {
    const email = input.email.toLowerCase().trim();
    if (await this.users.exists({ email })) {
      throw new ConflictException('An account with this email already exists');
    }
    const tenant = await this.tenants.create({
      name: input.farmName.trim(),
      slug: await this.uniqueSlug(input.farmName),
      modules: input.modules ?? MODULE_KEYS,
      subscription: {
        plan: 'trial',
        status: 'trialing',
        trialEndsAt: new Date(Date.now() + TRIAL_DAYS * 864e5),
      },
    });
    const user = await this.users.create({
      tenantId: tenant._id,
      name: input.name.trim(),
      email,
      phone: input.phone,
      passwordHash: await this.hash(input.password),
      role: Role.TenantAdmin,
    });
    return { tenant, user };
  }

  async login(dto: LoginDto) {
    const user = await this.users
      .findOne({ email: dto.email.toLowerCase().trim() })
      .select('+passwordHash');
    const ok = user && (await bcrypt.compare(dto.password, user.passwordHash));
    if (!user || !ok) throw new UnauthorizedException('Wrong email or password');
    if (!user.active) throw new UnauthorizedException('This account has been deactivated');
    if (user.role !== Role.SuperAdmin) {
      const tenant = await this.tenants.findById(user.tenantId).lean();
      if (!tenant || tenant.status !== 'active') {
        throw new UnauthorizedException('This farm account is suspended. Contact support.');
      }
    }
    user.lastLoginAt = new Date();
    await user.save();
    return { accessToken: await this.sign(String(user._id)), ...(await this.session(String(user._id))) };
  }

  sign(userId: string) {
    return this.jwt.signAsync({ sub: userId });
  }

  /** The signed-in user and their farm, for the frontend shell. */
  async session(userId: string) {
    const user = await this.users.findById(userId).lean();
    if (!user) throw new UnauthorizedException();
    const tenant = user.tenantId ? await this.tenants.findById(user.tenantId).lean() : null;
    return {
      user: {
        id: String(user._id),
        name: user.name,
        email: user.email,
        role: user.role,
      },
      tenant: tenant && {
        id: String(tenant._id),
        name: tenant.name,
        slug: tenant.slug,
        modules: tenant.modules,
        subscription: tenant.subscription,
      },
    };
  }
}

@Controller('auth')
export class AuthController {
  constructor(private readonly auth: AuthService) {}

  @Public()
  @Post('login')
  login(@Body() dto: LoginDto) {
    return this.auth.login(dto);
  }

  /** Self-service sign-up from the website: a new farm on a free trial. */
  @Public()
  @Post('register')
  async register(@Body() dto: RegisterDto) {
    const { user } = await this.auth.createTenantWithAdmin(dto);
    const id = String(user._id);
    return { accessToken: await this.auth.sign(id), ...(await this.auth.session(id)) };
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return this.auth.session(user.id);
  }
}
