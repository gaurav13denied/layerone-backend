import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnApplicationShutdown,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import bcrypt from 'bcryptjs';
import { Model, isValidObjectId } from 'mongoose';
import type { AuthUser } from '../common/auth.guard.js';
import { Role } from '../common/constants.js';
import { MailService } from '../mail/mail.service.js';
import { inviteMail, resetMail, verifyMail } from '../mail/mail.templates.js';
import { AttemptsService } from '../security/attempts.js';
import { Tenant, User, type UserDocument } from '../schemas/index.js';
import { AuthService, NO_PASSWORD } from './auth.js';
import { TokenService, appLink } from './tokens.js';

const BAD_LINK = 'This link is invalid or has expired. Ask for a new one.';
const BAD_INVITE = 'This invitation is invalid or has expired. Ask your farm admin to send a new one.';

/** Password reset, invitations and email verification. */
@Injectable()
export class AccountService implements OnApplicationShutdown {
  private readonly logger = new Logger('Account');
  private readonly background = new Set<Promise<unknown>>();

  constructor(
    private readonly auth: AuthService,
    private readonly tokens: TokenService,
    private readonly mail: MailService,
    private readonly attempts: AttemptsService,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
  ) {}

  /** Runs work the caller should not wait for (so its timing tells nothing). */
  private later(work: Promise<unknown>) {
    const p: Promise<unknown> = work
      .catch((e: Error) => this.logger.error(e.message))
      .finally(() => this.background.delete(p));
    this.background.add(p);
  }

  /** Waits for background work (shutdown and tests). */
  async settle() {
    await Promise.all(this.background);
  }

  async onApplicationShutdown() {
    await this.settle();
  }

  /** Stores a new password and ends every session the person has. */
  async setPassword(user: UserDocument, password: string) {
    user.passwordHash = await this.auth.hash(password);
    user.tokenVersion = (user.tokenVersion ?? 0) + 1;
    user.invitePending = false;
    await user.save();
    await this.tokens.revoke(user._id, ['reset', 'invite']);
    this.attempts.forget(user.email);
  }

  /* ----- forgotten password ----- */

  /** Returns at once, whether or not the account exists. */
  requestReset(email: string) {
    this.later(this.sendReset(email.toLowerCase().trim()));
  }

  private async sendReset(email: string) {
    const configured = this.mail.isConfigured();
    // In production without email there is nothing to deliver, and making a
    // token would cancel a link the super admin may just have handed out.
    if (!configured && process.env.NODE_ENV === 'production') return;
    if (!this.attempts.mayMailReset(email)) return;
    const user = await this.users.findOne({ email, active: true });
    if (!user) return;
    const { token } = await this.tokens.issue(user, 'reset', configured);
    const link = appLink('/reset-password', token);
    if (configured) await this.mail.send(resetMail(user.email, user.name, link));
    else this.mail.logDevLink('password reset', user.email, link);
  }

  async resetPassword(token: string, password: string) {
    const used = await this.tokens.consume(token, 'reset');
    const user = used ? await this.users.findById(used.userId) : null;
    if (!used || !user || !user.active) throw new BadRequestException(BAD_LINK);
    if (used.emailed) user.emailVerifiedAt ??= new Date();
    await this.setPassword(user, password);
  }

  /** Signed in and knows the current password. Returns the user with its new session version. */
  async changePassword(me: AuthUser, current: string, next: string, address: string) {
    this.attempts.beforePassword(me.email, address);
    const user = await this.users.findById(me.id).select('+passwordHash');
    if (!user) throw new UnauthorizedException();
    // 400, not 401: a typo here must not look like an expired session
    if (!(await bcrypt.compare(current, user.passwordHash))) {
      throw new BadRequestException('Your current password is wrong');
    }
    this.attempts.succeeded(me.email, address);
    if (current === next) throw new BadRequestException('Choose a password you are not using now');
    await this.setPassword(user, next);
    return user;
  }

  /** For a farm admin locked out while email is not set up. Only the super admin gets the link. */
  async adminResetLink(by: AuthUser, tenantId: string, email?: string) {
    const tenant = isValidObjectId(tenantId) ? await this.tenants.findById(tenantId).lean() : null;
    if (!tenant) throw new NotFoundException('Farm not found');
    const user = await this.users
      .findOne({
        tenantId: tenant._id,
        role: Role.TenantAdmin,
        active: true,
        ...(email ? { email: email.toLowerCase().trim() } : {}),
      })
      .sort({ createdAt: 1 });
    if (!user) throw new NotFoundException('No active admin of this farm has that email');
    const { token, expiresAt } = await this.tokens.issue(user, 'reset', false);
    this.logger.log(`Super admin ${by.id} made a password reset link for user ${String(user._id)}`);
    return { link: appLink('/reset-password', token), name: user.name, email: user.email, expiresAt };
  }

  /* ----- invitations ----- */

  /** Sends (or hands back) a fresh invitation. The link is returned only when it was not emailed. */
  private async deliverInvite(me: AuthUser, user: UserDocument) {
    const configured = this.mail.isConfigured();
    const farm = await this.tenants.findById(me.tenantId).select('name').lean();
    let issued = await this.tokens.issue(user, 'invite', configured);
    let sent = false;
    if (configured) {
      sent = await this.mail.send(
        inviteMail(user.email, user.name, farm?.name ?? 'your farm', me.name, appLink('/accept-invite', issued.token)),
      );
      // the link goes to the admin instead, so using it no longer proves the invitee's mailbox
      if (!sent) issued = await this.tokens.issue(user, 'invite', false);
    }
    return {
      emailed: sent,
      /** True when email is set up but this message could not be sent. */
      emailFailed: configured && !sent,
      expiresAt: issued.expiresAt,
      ...(sent ? {} : { link: appLink('/accept-invite', issued.token) }),
    };
  }

  async invite(me: AuthUser, input: { name: string; email: string; phone?: string; role: Role }) {
    const email = input.email.toLowerCase().trim();
    if (await this.users.exists({ email })) throw new ConflictException('Someone already uses this email');
    const user = await this.users.create({
      tenantId: me.tenantId,
      name: input.name.trim(),
      email,
      phone: input.phone,
      role: input.role,
      passwordHash: NO_PASSWORD,
      invitePending: true,
    });
    return { id: String(user._id), ...(await this.deliverInvite(me, user)) };
  }

  /** `user` must already be checked to belong to the caller's farm. */
  async resendInvite(me: AuthUser, user: UserDocument) {
    if (!user.invitePending) throw new BadRequestException('This person has already joined');
    if (!user.active) throw new BadRequestException('Activate this person before sending a new invitation');
    return { id: String(user._id), ...(await this.deliverInvite(me, user)) };
  }

  /** Cancels an invitation nobody has accepted: the account it created goes with it. */
  async revokeInvite(user: UserDocument) {
    // the filter guards against the invitee accepting in the same instant
    const res = await this.users.deleteOne({ _id: user._id, tenantId: user.tenantId, invitePending: true });
    if (!res.deletedCount) throw new BadRequestException('This person has already joined');
    await this.tokens.revoke(user._id, ['invite', 'reset', 'verify']);
  }

  private async openInvite(token: string) {
    const found = await this.tokens.peek(token, 'invite');
    const user = found ? await this.users.findById(found.userId) : null;
    const tenant = user?.tenantId ? await this.tenants.findById(user.tenantId).lean() : null;
    if (!user || !user.active || !user.invitePending || !tenant || tenant.status !== 'active') {
      throw new BadRequestException(BAD_INVITE);
    }
    return { user, tenant };
  }

  async inviteInfo(token: string) {
    const { user, tenant } = await this.openInvite(token);
    return { name: user.name, email: user.email, role: user.role, farm: tenant.name };
  }

  async acceptInvite(token: string, password: string) {
    const { user } = await this.openInvite(token);
    const used = await this.tokens.consume(token, 'invite');
    if (!used) throw new BadRequestException(BAD_INVITE);
    if (used.emailed) user.emailVerifiedAt ??= new Date();
    user.lastLoginAt = new Date();
    await this.setPassword(user, password);
    return user;
  }

  /* ----- email verification ----- */

  private async mailVerification(user: UserDocument) {
    const { token } = await this.tokens.issue(user, 'verify', true);
    return this.mail.send(verifyMail(user.email, user.name, appLink('/verify-email', token)));
  }

  /** After sign-up. Does nothing without email, and never holds up the sign-up. */
  verifyAfterSignup(user: UserDocument) {
    if (this.mail.isConfigured()) this.later(this.mailVerification(user));
  }

  async resendVerification(me: AuthUser) {
    const user = await this.users.findById(me.id);
    if (!user) throw new UnauthorizedException();
    if (user.emailVerifiedAt) return { ok: true, alreadyVerified: true };
    if (!this.mail.isConfigured()) throw new ServiceUnavailableException('Email is not set up on this server yet');
    if (!(await this.mailVerification(user))) {
      throw new BadGatewayException('The email could not be sent. Please try again later.');
    }
    return { ok: true, alreadyVerified: false };
  }

  async verifyEmail(token: string) {
    const used = await this.tokens.consume(token, 'verify');
    const user = used ? await this.users.findById(used.userId) : null;
    if (!user) throw new BadRequestException(BAD_LINK);
    user.emailVerifiedAt ??= new Date();
    await user.save();
  }
}
