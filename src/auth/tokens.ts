import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, type Types } from 'mongoose';
import { createHash, randomBytes } from 'node:crypto';
import { AuthToken, type AuthTokenType } from '../schemas/index.js';

const HOUR = 3_600_000;
export const TOKEN_LIFE: Record<AuthTokenType, number> = {
  reset: HOUR,
  invite: 7 * 24 * HOUR,
  verify: 24 * HOUR,
};

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

/** A website address to put in an email. Never taken from request headers, which a caller controls. */
export function appLink(path: string, token: string) {
  const base = (process.env.APP_URL || process.env.FRONTEND_URL?.split(',')[0] || 'http://localhost:3000')
    .trim()
    .replace(/\/+$/, '');
  // after "#": browsers never send that part to a server, so it stays out of access logs and referrers
  return `${base}${path}#token=${token}`;
}

/** One-time links. Only a hash is stored; a person has at most one live link of each kind. */
@Injectable()
export class TokenService {
  constructor(@InjectModel(AuthToken.name) private readonly tokens: Model<AuthToken>) {}

  /** Makes a new link token; any earlier one of the same kind stops working. */
  async issue(user: { _id: Types.ObjectId; tenantId: Types.ObjectId | null }, type: AuthTokenType, emailed: boolean) {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + TOKEN_LIFE[type]);
    const write = () =>
      this.tokens.updateOne(
        { userId: user._id, type },
        { $set: { tenantId: user.tenantId, tokenHash: hashToken(token), expiresAt, emailed } },
        { upsert: true },
      );
    // two requests at the same instant can both try to insert; the second then updates
    await write().catch((e: { code?: number }) => {
      if (e.code !== 11000) throw e;
      return write();
    });
    return { token, expiresAt };
  }

  private query(token: string, type: AuthTokenType) {
    return { tokenHash: hashToken(token), type, expiresAt: { $gt: new Date() } };
  }

  /** Reads without using it up. */
  peek(token: string, type: AuthTokenType) {
    return this.tokens.findOne(this.query(token, type)).lean();
  }

  /** Uses the link up. Atomic: of two requests with the same token only one gets it. */
  consume(token: string, type: AuthTokenType) {
    return this.tokens.findOneAndDelete(this.query(token, type)).lean();
  }

  async revoke(userId: Types.ObjectId | string, types: AuthTokenType[]) {
    await this.tokens.deleteMany({ userId, type: { $in: types } });
  }

  /** userId -> when their live invite runs out. */
  async liveInvites(tenantId: Types.ObjectId | null) {
    const rows = await this.tokens
      .find({ tenantId, type: 'invite', expiresAt: { $gt: new Date() } })
      .select('userId expiresAt')
      .lean();
    return new Map(rows.map((r) => [String(r.userId), r.expiresAt]));
  }
}
