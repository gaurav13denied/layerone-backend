import { Body, Controller, ForbiddenException, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { IsEmail, IsMongoId, IsOptional, IsString, Length, MaxLength, MinLength } from 'class-validator';
import { type AuthUser, CurrentUser, Public, Roles } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { MailService } from '../mail/mail.service.js';
import { AttemptsService } from '../security/attempts.js';
import { type RequestLike, clientAddresses, clientIpHeader } from '../security/client-ip.js';
import { type CookieResponse, clearSessionCookie, fromOurApp, setSessionCookie } from '../security/session-cookie.js';
import { AccountService } from './account.js';
import { AuthService, LoginDto, RegisterDto } from './auth.js';

class ForgotDto {
  @IsEmail() email: string;
}
class TokenDto {
  @IsString() @Length(20, 200) token: string;
}
class NewPasswordDto extends TokenDto {
  @IsString() @MinLength(8) @MaxLength(72) password: string;
}
class ChangePasswordDto {
  @IsString() @MinLength(1) @MaxLength(200) currentPassword: string;
  @IsString() @MinLength(8) @MaxLength(72) newPassword: string;
}
class AdminResetDto {
  @IsMongoId() tenantId: string;
  @IsOptional() @IsEmail() email?: string;
}

const RESET_REPLY = 'If an account uses that email, we have sent it a link to choose a new password.';
const NO_MAIL_REPLY =
  "Email isn't set up on this server yet, so no reset link can be sent. Ask your farm admin to set a new password, or contact support.";

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly account: AccountService,
    private readonly mail: MailService,
    private readonly attempts: AttemptsService,
  ) {}

  /**
   * The cookie is only given to our own pages: another site must not be able to
   * sign a visitor into an account of its choosing. API clients use accessToken.
   */
  private startSession<T extends { accessToken: string }>(req: RequestLike, res: CookieResponse, result: T): T {
    if (fromOurApp(req)) setSessionCookie(res, result.accessToken);
    return result;
  }

  @Public()
  @Post('login')
  async login(@Body() dto: LoginDto, @Req() req: RequestLike, @Res({ passthrough: true }) res: CookieResponse) {
    const email = dto.email.toLowerCase().trim();
    const { client } = clientAddresses(req);
    this.attempts.beforePassword(email, client);
    const result = await this.auth.login(dto);
    this.attempts.succeeded(email, client);
    return this.startSession(req, res, result);
  }

  /** Self-service sign-up from the website: a new farm on a free trial. */
  @Public()
  @Post('register')
  async register(@Body() dto: RegisterDto, @Req() req: RequestLike, @Res({ passthrough: true }) res: CookieResponse) {
    const { user } = await this.auth.createTenantWithAdmin(dto);
    this.account.verifyAfterSignup(user);
    return this.startSession(req, res, await this.auth.signedIn(user));
  }

  /** Public so that an expired session can still be cleared. */
  @Public()
  @Post('logout')
  @HttpCode(200)
  logout(@Req() req: RequestLike, @Res({ passthrough: true }) res: CookieResponse) {
    if (!fromOurApp(req)) throw new ForbiddenException('This request did not come from the LayerOne website');
    clearSessionCookie(res);
    return { ok: true };
  }

  @Get('me')
  me(@CurrentUser() user: AuthUser) {
    return this.auth.session(user.id);
  }

  /** Always the same answer for any email. The link itself is never returned here. */
  @Public()
  @Post('forgot-password')
  @HttpCode(200)
  forgotPassword(@Body() dto: ForgotDto) {
    this.account.requestReset(dto.email);
    return this.mail.isConfigured()
      ? { ok: true, message: RESET_REPLY }
      : { ok: true, emailAvailable: false, message: NO_MAIL_REPLY };
  }

  @Public()
  @Post('reset-password')
  @HttpCode(200)
  async resetPassword(@Body() dto: NewPasswordDto) {
    await this.account.resetPassword(dto.token, dto.password);
    return { ok: true };
  }

  /** Ends every other session; this one gets a new token. */
  @Post('change-password')
  @HttpCode(200)
  async changePassword(
    @CurrentUser() me: AuthUser,
    @Body() dto: ChangePasswordDto,
    @Req() req: RequestLike,
    @Res({ passthrough: true }) res: CookieResponse,
  ) {
    const user = await this.account.changePassword(me, dto.currentPassword, dto.newPassword, clientAddresses(req).client);
    const result = this.startSession(req, res, await this.auth.signedIn(user));
    return { ok: true, accessToken: result.accessToken };
  }

  /* The token travels in the body, never in the URL, so it is not written to access logs. */
  @Public()
  @Post('invite-info')
  @HttpCode(200)
  inviteInfo(@Body() dto: TokenDto) {
    return this.account.inviteInfo(dto.token);
  }

  @Public()
  @Post('accept-invite')
  async acceptInvite(@Body() dto: NewPasswordDto, @Req() req: RequestLike, @Res({ passthrough: true }) res: CookieResponse) {
    const user = await this.account.acceptInvite(dto.token, dto.password);
    return this.startSession(req, res, await this.auth.signedIn(user));
  }

  @Public()
  @Post('verify-email')
  @HttpCode(200)
  async verifyEmail(@Body() dto: TokenDto) {
    await this.account.verifyEmail(dto.token);
    return { ok: true };
  }

  @Post('resend-verification')
  @HttpCode(200)
  resendVerification(@CurrentUser() me: AuthUser) {
    return this.account.resendVerification(me);
  }

  @Roles(Role.SuperAdmin)
  @Post('admin/reset-link')
  adminResetLink(@CurrentUser() me: AuthUser, @Body() dto: AdminResetDto) {
    return this.account.adminResetLink(me, dto.tenantId, dto.email);
  }

  /** For checking after deployment that rate limits see real visitor addresses. */
  @Roles(Role.SuperAdmin)
  @Get('admin/client-ip')
  clientIp(@Req() req: RequestLike) {
    return {
      ...clientAddresses(req),
      requestIp: req.ip,
      edgeHeader: clientIpHeader() || null,
      edgeHeaderValue: (clientIpHeader() && req.headers[clientIpHeader()]) || null,
      forwardedFor: req.headers['x-forwarded-for'] ?? null,
      proxySecretConfigured: !!process.env.PROXY_SHARED_SECRET,
    };
  }
}
