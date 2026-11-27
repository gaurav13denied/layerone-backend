import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { getModelToken } from '@nestjs/mongoose';
import type { Model } from 'mongoose';
import { createHash } from 'node:crypto';
import { type AddressInfo, createServer } from 'node:net';
import { AccountService } from '../src/auth/account.js';
import { MailService, type Mail } from '../src/mail/mail.service.js';
import { AuthToken, User } from '../src/schemas/index.js';
import { clientAddresses } from '../src/security/client-ip.js';
import { rateLimitEnabled } from '../src/security/rate-limit.js';
import { SUPER, bootApp } from './helpers.js';

/** Password reset, invitations, email check, cookie sessions, CSRF and rate limits. */

const PASSWORD = 'farm-test-pass';
const APP = { 'X-Requested-With': 'layerone' };
const ORIGIN = 'http://localhost:3000';
const SMTP_VARS = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'MAIL_FROM'];

describe('account security', () => {
  let t: Awaited<ReturnType<typeof bootApp>>;
  let account: AccountService;
  let mail: MailService;
  let tokens: Model<AuthToken>;
  let users: Model<User>;

  beforeAll(async () => {
    for (const v of [...SMTP_VARS, 'FRONTEND_URL', 'APP_URL', 'PROXY_SHARED_SECRET', 'CLIENT_IP_HEADER']) delete process.env[v];
    // switched on at boot; individual blocks turn it off so unrelated flows are not counted
    process.env.RATE_LIMIT_ENABLED = 'true';
    t = await bootApp();
    account = t.app.get(AccountService);
    mail = t.app.get(MailService);
    tokens = t.app.get<Model<AuthToken>>(getModelToken(AuthToken.name));
    users = t.app.get<Model<User>>(getModelToken(User.name));
    await tokens.init(); // the unique indexes must exist before they are relied on
    process.env.RATE_LIMIT_ENABLED = 'false';
  }, 120_000);

  afterAll(async () => {
    await t.close();
  });

  afterEach(async () => {
    await account.settle();
    vi.restoreAllMocks();
  });

  /* ----- helpers ----- */

  /** Pretends email is set up and collects what would be sent. */
  function mailOn(delivers = true) {
    const sent: Mail[] = [];
    vi.spyOn(mail, 'isConfigured').mockReturnValue(true);
    vi.spyOn(mail, 'send').mockImplementation(async (m) => {
      sent.push(m);
      return delivers;
    });
    return sent;
  }
  const tokenIn = (text: string) => {
    const m = /#token=([A-Za-z0-9_-]+)/.exec(text);
    if (!m) throw new Error(`no link in: ${text}`);
    return m[1];
  };
  const post = (path: string, body: object = {}) => t.http().post(`/api${path}`).send(body);
  const login = (email: string, password = PASSWORD) => post('/auth/login', { email, password });
  const cookieOf = (res: { headers: Record<string, unknown> }) =>
    ((res.headers['set-cookie'] as string[] | undefined) ?? []).find((c) => c.startsWith('lo_session='));
  async function cookieLogin(email: string, password = PASSWORD) {
    const res = await login(email, password).set(APP).set('Origin', ORIGIN).expect(201);
    return cookieOf(res)!.split(';')[0];
  }
  const me = (token: string) => t.as(token).get('/auth/me');
  /** Asks for a reset link while email is on and returns the token that was mailed. */
  async function mailedReset(email: string) {
    const sent = mailOn();
    await post('/auth/forgot-password', { email }).expect(200);
    await account.settle();
    vi.restoreAllMocks();
    return tokenIn(sent.at(-1)!.text);
  }

  /* ================= cookie sessions ================= */

  describe('cookie sessions and CSRF', () => {
    it('gives the website an httpOnly cookie and API clients just the token', async () => {
      const farm = await t.newFarm('Cookie');
      const web = await login(farm.email).set(APP).set('Origin', ORIGIN).expect(201);
      const cookie = cookieOf(web)!;
      expect(cookie).toMatch(/HttpOnly/i);
      expect(cookie).toMatch(/SameSite=Lax/i);
      expect(cookie).toMatch(/Path=\//);
      expect(cookie).toMatch(/Expires=/i);
      expect(cookie).not.toMatch(/Secure/i);
      expect(cookie).not.toMatch(/Domain=/i);
      expect(web.body.accessToken).toBeTruthy();

      const api = await login(farm.email).expect(201);
      expect(cookieOf(api)).toBeUndefined();
      expect(api.body.accessToken).toBeTruthy();
    });

    it('marks the cookie Secure in production', async () => {
      const farm = await t.newFarm('Secure');
      const before = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        const res = await login(farm.email).set(APP).expect(201);
        expect(cookieOf(res)).toMatch(/Secure/i);
      } finally {
        process.env.NODE_ENV = before;
      }
    });

    it('does not let another site sign a visitor in (login CSRF)', async () => {
      const farm = await t.newFarm('LoginCsrf');
      const foreign = await login(farm.email).set(APP).set('Origin', 'https://evil.example').expect(201);
      expect(cookieOf(foreign)).toBeUndefined();
      const form = await t.http().post('/api/auth/login').type('form').send({ email: farm.email, password: PASSWORD }).expect(201);
      expect(cookieOf(form)).toBeUndefined();
    });

    it('sets the cookie on sign-up', async () => {
      const res = await post('/auth/register', { farmName: 'Cookie Signup', name: 'Asha', email: 'cookie-signup@test.local', password: PASSWORD })
        .set(APP)
        .expect(201);
      expect(cookieOf(res)).toBeTruthy();
      expect(res.body.user.emailVerified).toBe(false);
      expect(res.body.emailAvailable).toBe(false);
    });

    it('accepts the cookie to read, and needs proof of origin to change anything', async () => {
      const farm = await t.newFarm('Csrf');
      const cookie = await cookieLogin(farm.email);
      const get = await t.http().get('/api/auth/me').set('Cookie', cookie).expect(200);
      expect(get.body.user.email).toBe(farm.email);
      expect(get.headers['cache-control']).toBe('no-store');

      const add = () => t.http().post('/api/printer-accounts').set('Cookie', cookie).send({ label: 'Room', connection: 'manual' });
      await add().expect(403);
      await add().set('Origin', ORIGIN).expect(403); // right origin, but no header
      await add().set('X-Requested-With', 'XMLHttpRequest').expect(403);
      await add().set(APP).set('Origin', 'https://evil.example').expect(403);
      await add().set(APP).set('Origin', 'null').expect(403);
      await add().set(APP).set('Origin', 'https://evil.example').set('Sec-Fetch-Site', 'cross-site').expect(403);
      await add().set(APP).set('Origin', ORIGIN).expect(201);
      // a second website address the settings do not list, as the browser itself reports it
      await add().set(APP).set('Origin', 'https://preview.example').set('Sec-Fetch-Site', 'same-origin').expect(201);
      for (const method of ['patch', 'put', 'delete'] as const) {
        const res = await t.http()[method]('/api/users/000000000000000000000000').set('Cookie', cookie).send({});
        expect([403, 404]).toContain(res.status);
        if (method !== 'put') expect(res.status).toBe(403);
      }
      const list = await t.http().get('/api/printers').set('Cookie', cookie).expect(200);
      expect(list.body.accounts).toHaveLength(2);
    });

    it('leaves Bearer clients alone, and never falls back from a bad Bearer to the cookie', async () => {
      const farm = await t.newFarm('Bearer');
      const cookie = await cookieLogin(farm.email);
      await farm.post('/printer-accounts', { label: 'Room', connection: 'manual' }).expect(201);
      // the old website: Bearer from another origin
      await farm.post('/printer-accounts', { label: 'Two', connection: 'manual' }).set('Origin', ORIGIN).expect(201);
      await t.http().get('/api/auth/me').set('Authorization', 'Bearer nonsense').set('Cookie', cookie).expect(401);
      await t.http().get('/api/auth/me').set('Cookie', 'lo_session=nonsense').expect(401);
      await t.http().get('/api/auth/me').expect(401);
    });

    it('uploads and downloads a file with the cookie', async () => {
      const farm = await t.newFarm('CookieFile');
      const cookie = await cookieLogin(farm.email);
      const client = (await farm.post('/clients', { name: 'Acme' }).expect(201)).body.id as string;
      const bytes = Buffer.from(['%PDF-1.4', '1 0 obj', 'endobj', '%%EOF', ''].join(String.fromCharCode(10)));
      // multipart is the one write a plain HTML form could also send cross-site
      const upload = () =>
        t.http().post(`/api/clients/${client}/documents`).set('Cookie', cookie).attach('file', bytes, 'po.pdf');
      await upload().expect(403);
      await upload().set(APP).set('Origin', 'https://evil.example').expect(403);
      const saved = await upload().set(APP).set('Origin', ORIGIN).expect(201);
      const file = await t.http().get(`/api/clients/${client}/documents/${saved.body.id}`).set('Cookie', cookie).buffer(true)
        .parse((res, done) => {
          const parts: Buffer[] = [];
          res.on('data', (c: Buffer) => parts.push(c));
          res.on('end', () => done(null, Buffer.concat(parts)));
        })
        .expect(200);
      expect(Buffer.compare(file.body as Buffer, bytes)).toBe(0);
    });

    it('signs out by clearing the cookie, only for our own pages', async () => {
      const res = await post('/auth/logout').set(APP).set('Origin', ORIGIN).expect(200);
      expect(cookieOf(res)).toMatch(/lo_session=;.*Expires=Thu, 01 Jan 1970/i);
      await post('/auth/logout').expect(403);
      await post('/auth/logout').set(APP).set('Origin', 'https://evil.example').expect(403);
    });

    it('still honours tokens issued before this release (no version inside) until the password changes', async () => {
      const farm = await t.newFarm('OldToken');
      const old = await t.app.get(JwtService).signAsync({ sub: farm.userId });
      await users.collection.updateOne({ email: farm.email }, { $unset: { tokenVersion: 1, invitePending: 1, emailVerifiedAt: 1 } });
      await me(old).expect(200);
      await post('/auth/reset-password', { token: await mailedReset(farm.email), password: 'brand-new-pass' }).expect(200);
      await me(old).expect(401);
    });
  });

  /* ================= forgotten password ================= */

  describe('forgot and reset password', () => {
    it('answers the same for any email and never returns a link', async () => {
      const farm = await t.newFarm('Forgot');
      const off = await post('/auth/forgot-password', { email: farm.email }).expect(200);
      const offUnknown = await post('/auth/forgot-password', { email: 'nobody@test.local' }).expect(200);
      expect(off.body).toEqual(offUnknown.body);
      expect(off.body.emailAvailable).toBe(false);
      await account.settle();

      mailOn();
      const on = await post('/auth/forgot-password', { email: farm.email }).expect(200);
      const onUnknown = await post('/auth/forgot-password', { email: 'nobody@test.local' }).expect(200);
      expect(on.body).toEqual(onUnknown.body);
      expect(on.body).not.toHaveProperty('emailAvailable');
      expect(JSON.stringify([off.body, on.body])).not.toMatch(/token|reset-password/);
      await post('/auth/forgot-password', { email: 'not-an-email' }).expect(400);
    });

    it('answers before the mail is sent, so timing tells nothing', async () => {
      const farm = await t.newFarm('Timing');
      mailOn();
      let release!: () => void;
      let started = false;
      vi.spyOn(mail, 'send').mockImplementation(() => {
        started = true;
        return new Promise((resolve) => (release = () => resolve(true)));
      });
      await post('/auth/forgot-password', { email: farm.email }).expect(200); // would hang if it waited
      await vi.waitFor(() => expect(started).toBe(true));
      release();
    });

    it('mails only an existing, active person', async () => {
      const farm = await t.newFarm('MailOnly');
      const member = await farm.member('operator');
      const email = (await member.get('/auth/me').expect(200)).body.user.email as string;
      const id = (await member.get('/auth/me')).body.user.id as string;
      await farm.patch(`/users/${id}`, { active: false }).expect(200);
      const sent = mailOn();
      await post('/auth/forgot-password', { email }).expect(200);
      await post('/auth/forgot-password', { email: 'ghost@test.local' }).expect(200);
      await post('/auth/forgot-password', { email: farm.email.toUpperCase() }).expect(200);
      await account.settle();
      expect(sent.map((m) => m.to)).toEqual([farm.email]);
      expect(sent[0].text).toContain('http://localhost:3000/reset-password#token=');
    });

    it('stores only a hash, works once, lasts an hour and replaces earlier links', async () => {
      const farm = await t.newFarm('Once');
      const first = await mailedReset(farm.email);
      const second = await mailedReset(farm.email);
      expect(Buffer.from(second, 'base64url')).toHaveLength(32);
      const rows = await tokens.find({ userId: farm.userId, type: 'reset' }).lean();
      expect(rows).toHaveLength(1);
      expect(rows[0].tokenHash).toBe(createHash('sha256').update(second).digest('hex'));
      expect(JSON.stringify(rows)).not.toContain(second);
      const life = rows[0].expiresAt.getTime() - Date.now();
      expect(life).toBeGreaterThan(59 * 60_000);
      expect(life).toBeLessThanOrEqual(60 * 60_000);

      await post('/auth/reset-password', { token: first, password: 'brand-new-pass' }).expect(400);
      await post('/auth/reset-password', { token: second, password: 'short' }).expect(400); // not used up
      await post('/auth/reset-password', { token: second, password: 'brand-new-pass' }).expect(200);
      const again = await post('/auth/reset-password', { token: second, password: 'another-pass-1' }).expect(400);
      expect(again.body.message).toMatch(/invalid or has expired/);
      await login(farm.email, 'brand-new-pass').expect(201);
      await login(farm.email, 'another-pass-1').expect(401);
    });

    it('gives one winner when the same link is used twice at once', async () => {
      const farm = await t.newFarm('Race');
      const token = await mailedReset(farm.email);
      const results = await Promise.all([1, 2, 3].map((n) => post('/auth/reset-password', { token, password: `raced-pass-${n}` })));
      expect(results.map((r) => r.status).sort()).toEqual([200, 400, 400]);
    });

    it('refuses an expired link and a link of another kind', async () => {
      const farm = await t.newFarm('Expired');
      const token = await mailedReset(farm.email);
      await tokens.updateOne({ userId: farm.userId, type: 'reset' }, { expiresAt: new Date(Date.now() - 1000) });
      await post('/auth/reset-password', { token, password: 'brand-new-pass' }).expect(400);

      const fresh = await mailedReset(farm.email);
      await post('/auth/verify-email', { token: fresh }).expect(400);
      await post('/auth/accept-invite', { token: fresh, password: 'brand-new-pass' }).expect(400);
      await post('/auth/reset-password', { token: fresh, password: 'brand-new-pass' }).expect(200);
    });

    it('ends every existing session, and a mailed link proves the address', async () => {
      const farm = await t.newFarm('Sessions');
      const cookie = await cookieLogin(farm.email);
      const other = (await login(farm.email).expect(201)).body.accessToken as string;
      await post('/auth/reset-password', { token: await mailedReset(farm.email), password: 'brand-new-pass' }).expect(200);
      await farm.get('/auth/me').expect(401);
      await me(other).expect(401);
      await t.http().get('/api/auth/me').set('Cookie', cookie).expect(401);
      await login(farm.email).expect(401);
      const fresh = (await login(farm.email, 'brand-new-pass').expect(201)).body;
      expect(fresh.user.emailVerified).toBe(true);
      await me(fresh.accessToken).expect(200);
    });

    it('without email: logs the link in development, and in production creates and logs nothing', async () => {
      const farm = await t.newFarm('NoMail');
      const lines: string[] = [];
      for (const level of ['log', 'warn', 'error'] as const) {
        vi.spyOn(Logger.prototype, level).mockImplementation((m: unknown) => void lines.push(String(m)));
      }
      await post('/auth/forgot-password', { email: farm.email }).expect(200);
      await account.settle();
      expect(lines.join('\n')).toMatch(/DEV ONLY password reset link .*#token=/);
      expect(await mail.send({ to: farm.email, subject: 's', text: 't', html: 'h' })).toBe(false);

      await tokens.deleteMany({ userId: farm.userId });
      lines.length = 0;
      const before = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        await post('/auth/forgot-password', { email: farm.email }).expect(200);
        await account.settle();
        mail.logDevLink('password reset', farm.email, 'http://x/#token=secret');
      } finally {
        process.env.NODE_ENV = before;
      }
      expect(lines.join('\n')).not.toMatch(/#token=/);
      expect(await tokens.countDocuments({ userId: farm.userId })).toBe(0);
    });

    it('sends through a real SMTP conversation, and says so when the server refuses', async () => {
      let received = '';
      let refuse = false;
      const server = createServer((socket) => {
        let data = false;
        let buffer = '';
        socket.write('220 test\r\n');
        socket.on('data', (chunk) => {
          buffer += chunk.toString();
          let end: number;
          while ((end = buffer.indexOf('\r\n')) >= 0) {
            const line = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            if (data) {
              if (line === '.') {
                data = false;
                socket.write('250 queued\r\n');
              } else received += `${line}\n`;
            } else if (/^EHLO/i.test(line)) socket.write('250-test\r\n250 AUTH PLAIN\r\n');
            else if (/^AUTH/i.test(line)) socket.write(refuse ? '535 no\r\n' : '235 ok\r\n');
            else if (/^DATA/i.test(line)) {
              data = true;
              socket.write('354 go\r\n');
            } else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
            else socket.write('250 ok\r\n');
          }
        });
        socket.on('error', () => undefined);
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      Object.assign(process.env, {
        SMTP_HOST: '127.0.0.1',
        SMTP_PORT: String((server.address() as AddressInfo).port),
        SMTP_USER: 'user',
        SMTP_PASS: 'pass',
        MAIL_FROM: 'LayerOne <no-reply@test.local>',
        APP_URL: 'https://app.example.com/',
      });
      try {
        const farm = await t.newFarm('Smtp');
        await account.settle(); // the sign-up verification mail
        received = '';
        await post('/auth/forgot-password', { email: farm.email }).expect(200);
        await account.settle();
        const body = received.replace(/=\n/g, '').replace(/=3D/g, '=');
        expect(body).toContain(`To: ${farm.email}`);
        const token = /https:\/\/app\.example\.com\/reset-password#token=([A-Za-z0-9_-]{43})/.exec(body)![1];
        await post('/auth/reset-password', { token, password: 'brand-new-pass' }).expect(200);

        refuse = true;
        vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
        expect(await mail.send({ to: farm.email, subject: 's', text: 't', html: 'h' })).toBe(false);
      } finally {
        for (const v of [...SMTP_VARS, 'APP_URL']) delete process.env[v];
        server.close();
      }
    });
  });

  /* ================= change password ================= */

  describe('change password', () => {
    it('needs the current password, ends other sessions and keeps this one', async () => {
      const farm = await t.newFarm('Change');
      const cookie = await cookieLogin(farm.email);
      const change = (body: object) => t.http().post('/api/auth/change-password').set('Cookie', cookie).send(body);
      await change({ currentPassword: PASSWORD, newPassword: 'changed-pass-1' }).expect(403); // CSRF
      await change({ currentPassword: 'wrong-one', newPassword: 'changed-pass-1' }).set(APP).expect(400);
      await change({ currentPassword: PASSWORD, newPassword: 'short' }).set(APP).expect(400);
      await change({ currentPassword: PASSWORD, newPassword: PASSWORD }).set(APP).expect(400);
      const res = await change({ currentPassword: PASSWORD, newPassword: 'changed-pass-1' }).set(APP).set('Origin', ORIGIN).expect(200);
      const next = cookieOf(res)!.split(';')[0];
      await t.http().get('/api/auth/me').set('Cookie', next).expect(200);
      await t.http().get('/api/auth/me').set('Cookie', cookie).expect(401);
      await farm.get('/auth/me').expect(401);
      await me(res.body.accessToken).expect(200);
      await login(farm.email).expect(401);
      await login(farm.email, 'changed-pass-1').expect(201);
      await post('/auth/change-password', { currentPassword: 'x', newPassword: 'changed-pass-2' }).expect(401);
    });

    it('signs a member out when the admin sets their password or deactivates them', async () => {
      const farm = await t.newFarm('AdminSets');
      const member = await farm.member('operator');
      const { id, email } = (await member.get('/auth/me').expect(200)).body.user;
      await farm.patch(`/users/${id}`, { password: 'set-by-admin-1' }).expect(200);
      await member.get('/auth/me').expect(401);
      const again = await t.login(email, 'set-by-admin-1');
      await farm.patch(`/users/${id}`, { name: 'Renamed' }).expect(200);
      await again.get('/auth/me').expect(200);
      await farm.patch(`/users/${id}`, { active: false }).expect(200);
      await farm.patch(`/users/${id}`, { active: true }).expect(200);
      await again.get('/auth/me').expect(401); // an old session does not come back
    });
  });

  /* ================= super admin ================= */

  describe('super admin reset link', () => {
    it('is only for the super admin and only for that farm’s admins', async () => {
      const farm = await t.newFarm('Locked');
      const other = await t.newFarm('LockedOther');
      const member = await farm.member('manager');
      const memberEmail = (await member.get('/auth/me')).body.user.email as string;
      const boss = await t.superAdmin();
      const body = { tenantId: farm.tenantId };
      await post('/auth/admin/reset-link', body).expect(401);
      await farm.post('/auth/admin/reset-link', body).expect(403);
      await member.post('/auth/admin/reset-link', body).expect(403);
      await boss.post('/auth/admin/reset-link', { tenantId: '000000000000000000000000' }).expect(404);
      await boss.post('/auth/admin/reset-link', { tenantId: 'junk' }).expect(400);
      await boss.post('/auth/admin/reset-link', { ...body, email: memberEmail }).expect(404);
      await boss.post('/auth/admin/reset-link', { ...body, email: other.email }).expect(404);
      await boss.post('/auth/admin/reset-link', { ...body, email: SUPER.email }).expect(404);

      const res = await boss.post('/auth/admin/reset-link', body).expect(201);
      expect(res.body.email).toBe(farm.email);
      const token = tokenIn(res.body.link);

      // an anonymous request while email is off (production) must not cancel it
      const before = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        await post('/auth/forgot-password', { email: farm.email }).expect(200);
        await account.settle();
      } finally {
        process.env.NODE_ENV = before;
      }
      await post('/auth/reset-password', { token, password: 'recovered-pass-1' }).expect(200);
      const back = await login(farm.email, 'recovered-pass-1').expect(201);
      expect(back.body.user.emailVerified).toBe(false); // handed over by hand: proves no mailbox
    });

    it('shows the super admin what the rate limiter sees', async () => {
      const farm = await t.newFarm('Diag');
      await farm.get('/auth/admin/client-ip').expect(403);
      const res = await (await t.superAdmin()).get('/auth/admin/client-ip').set('X-Forwarded-For', '203.0.113.9').expect(200);
      expect(res.body).toMatchObject({ client: '203.0.113.9', verified: false, proxySecretConfigured: false });
    });
  });

  /* ================= invitations ================= */

  describe('invitations', () => {
    const invite = (farm: { post: (p: string, b?: object) => any }, email: string, role = 'packer') =>
      farm.post('/users/invite', { name: 'New Person', email, role });

    it('without email, hands the link to the admin once; accepting sets the password', async () => {
      const farm = await t.newFarm('Invite');
      const res = await invite(farm, 'Invitee1@test.local').expect(201);
      expect(res.body).toMatchObject({ emailed: false, emailFailed: false });
      expect(res.body.link).toContain('/accept-invite#token=');
      const token = tokenIn(res.body.link);

      const list = (await farm.get('/users').expect(200)).body;
      const row = list.find((u: { id: string }) => u.id === res.body.id);
      expect(row).toMatchObject({ email: 'invitee1@test.local', role: 'packer', invitePending: true, active: true });
      expect(new Date(row.inviteExpiresAt).getTime() - Date.now()).toBeGreaterThan(6.9 * 864e5);
      expect(JSON.stringify(list)).not.toContain(token);
      expect(JSON.stringify(list)).not.toMatch(/passwordHash|tokenHash/);

      for (const guess of ['!no-password', PASSWORD, 'password']) await login('invitee1@test.local', guess).expect(401);
      const info = await post('/auth/invite-info', { token }).expect(200);
      expect(info.body).toMatchObject({ email: 'invitee1@test.local', role: 'packer', name: 'New Person' });
      await post('/auth/accept-invite', { token, password: 'short' }).expect(400);
      const accepted = await post('/auth/accept-invite', { token, password: 'my-own-pass-1' }).set(APP).set('Origin', ORIGIN).expect(201);
      expect(cookieOf(accepted)).toBeTruthy();
      expect(accepted.body.user).toMatchObject({ role: 'packer', emailVerified: false });
      expect(accepted.body.tenant.id).toBe(farm.tenantId);
      await me(accepted.body.accessToken).expect(200);
      await login('invitee1@test.local', 'my-own-pass-1').expect(201);
      await post('/auth/accept-invite', { token, password: 'second-try-pass' }).expect(400);
      await post('/auth/invite-info', { token }).expect(400);
      await farm.post(`/users/${res.body.id}/invite/resend`).expect(400);
      await farm.del(`/users/${res.body.id}/invite`).expect(400);
      await login('invitee1@test.local', 'my-own-pass-1').expect(201);
    });

    it('emails the link when it can, and then does not show it', async () => {
      const farm = await t.newFarm('InviteMail');
      const sent = mailOn();
      const res = await invite(farm, 'invitee2@test.local', 'accountant').expect(201);
      expect(res.body).toMatchObject({ emailed: true, emailFailed: false });
      expect(res.body).not.toHaveProperty('link');
      expect(sent[0].to).toBe('invitee2@test.local');
      const accepted = await post('/auth/accept-invite', { token: tokenIn(sent[0].text), password: 'my-own-pass-1' }).expect(201);
      expect(accepted.body.user.emailVerified).toBe(true);
    });

    it('never says it emailed when sending failed', async () => {
      const farm = await t.newFarm('InviteFail');
      const sent = mailOn(false);
      const res = await invite(farm, 'invitee3@test.local').expect(201);
      expect(res.body).toMatchObject({ emailed: false, emailFailed: true });
      expect(tokenIn(res.body.link)).not.toBe(tokenIn(sent[0].text));
      const accepted = await post('/auth/accept-invite', { token: tokenIn(res.body.link), password: 'my-own-pass-1' }).expect(201);
      expect(accepted.body.user.emailVerified).toBe(false);
    });

    it('resend replaces the old link, revoke removes the person, expiry is honoured', async () => {
      const farm = await t.newFarm('InviteAgain');
      const first = (await invite(farm, 'invitee4@test.local').expect(201)).body;
      const second = (await farm.post(`/users/${first.id}/invite/resend`).expect(201)).body;
      await post('/auth/invite-info', { token: tokenIn(first.link) }).expect(400);
      await post('/auth/invite-info', { token: tokenIn(second.link) }).expect(200);

      await tokens.updateOne({ userId: first.id, type: 'invite' }, { expiresAt: new Date(Date.now() - 1000) });
      await post('/auth/accept-invite', { token: tokenIn(second.link), password: 'my-own-pass-1' }).expect(400);
      const row = (await farm.get('/users')).body.find((u: { id: string }) => u.id === first.id);
      expect(row).toMatchObject({ invitePending: true, inviteExpiresAt: null });

      const third = (await farm.post(`/users/${first.id}/invite/resend`).expect(201)).body;
      await farm.del(`/users/${first.id}/invite`).expect(200);
      await post('/auth/accept-invite', { token: tokenIn(third.link), password: 'my-own-pass-1' }).expect(400);
      expect(await users.countDocuments({ email: 'invitee4@test.local' })).toBe(0);
      expect(await tokens.countDocuments({ userId: first.id })).toBe(0);
      await invite(farm, 'invitee4@test.local').expect(201); // the address is free again
    });

    it('checks the input, the role and who is asking', async () => {
      const farm = await t.newFarm('InviteRoles');
      await invite(farm, 'not-an-email').expect(400);
      await invite(farm, 'x1@test.local', 'super_admin').expect(400);
      await invite(farm, farm.email.toUpperCase()).expect(409);
      for (const role of ['manager', 'operator', 'packer', 'accountant'] as const) {
        const member = await farm.member(role);
        await invite(member, `by-${role}@test.local`).expect(403);
        await member.post('/users/000000000000000000000000/invite/resend').expect(403);
        await member.del('/users/000000000000000000000000/invite').expect(403);
      }
      await post('/users/invite', { name: 'Anon', email: 'anon@test.local', role: 'packer' }).expect(401);
    });

    it('keeps each farm to itself', async () => {
      const a = await t.newFarm('IsoA');
      const b = await t.newFarm('IsoB');
      const res = await b.post('/users/invite', { name: 'Bee', email: 'bee@test.local', role: 'packer' }).expect(201);
      await a.post(`/users/${res.body.id}/invite/resend`).expect(404);
      await a.del(`/users/${res.body.id}/invite`).expect(404);
      await a.post('/users/junk/invite/resend').expect(404);
      expect(JSON.stringify((await a.get('/users')).body)).not.toContain('bee@test.local');
      await post('/auth/invite-info', { token: tokenIn(res.body.link) }).expect(200);
      // the farm comes from who is signed in, never from the body
      const sneaky = await a.post('/users/invite', { name: 'Sneaky', email: 'sneaky@test.local', role: 'packer', tenantId: b.tenantId }).expect(201);
      expect((await users.findById(sneaky.body.id).lean())!.tenantId!.toString()).toBe(a.tenantId);
    });

    it('does not count an invitation as an admin', async () => {
      const farm = await t.newFarm('LastAdmin');
      const pending = (await invite(farm, 'co-admin@test.local', 'tenant_admin').expect(201)).body;
      await farm.patch(`/users/${farm.userId}`, { role: 'manager' }).expect(400);
      await farm.patch(`/users/${farm.userId}`, { active: false }).expect(400);
      // changing or removing the invitation itself is always fine
      await farm.patch(`/users/${pending.id}`, { role: 'manager' }).expect(200);
      await farm.patch(`/users/${pending.id}`, { role: 'tenant_admin' }).expect(200);
      await farm.del(`/users/${pending.id}`).expect(200);
      await post('/auth/invite-info', { token: tokenIn(pending.link) }).expect(400);
    });

    it('stops when the person is deactivated or the farm suspended', async () => {
      const farm = await t.newFarm('InviteOff');
      const one = (await invite(farm, 'off1@test.local').expect(201)).body;
      await farm.patch(`/users/${one.id}`, { active: false }).expect(200);
      await post('/auth/accept-invite', { token: tokenIn(one.link), password: 'my-own-pass-1' }).expect(400);
      await farm.post(`/users/${one.id}/invite/resend`).expect(400);

      const two = (await invite(farm, 'off2@test.local').expect(201)).body;
      const boss = await t.superAdmin();
      await boss.patch(`/admin/tenants/${farm.tenantId}`, { status: 'suspended' }).expect(200);
      await post('/auth/accept-invite', { token: tokenIn(two.link), password: 'my-own-pass-1' }).expect(400);
      await boss.patch(`/admin/tenants/${farm.tenantId}`, { status: 'active' }).expect(200);
      await post('/auth/accept-invite', { token: tokenIn(two.link), password: 'my-own-pass-1' }).expect(201);
    });

    it('still allows adding someone with a temporary password', async () => {
      const farm = await t.newFarm('TempPass');
      const res = await farm.post('/users', { name: 'Temp', email: 'temp@test.local', role: 'operator', password: PASSWORD }).expect(201);
      expect(res.body).toMatchObject({ invitePending: false, inviteExpiresAt: null });
      await login('temp@test.local').expect(201);
    });
  });

  /* ================= email verification ================= */

  describe('email verification', () => {
    const signUp = (email: string) =>
      post('/auth/register', { farmName: 'Verify Farm', name: 'Vee', email, password: PASSWORD });

    it('does nothing and blocks nobody while email is not set up', async () => {
      const res = await signUp('v0@test.local').expect(201);
      await account.settle();
      expect(await tokens.countDocuments({ userId: res.body.user.id })).toBe(0);
      expect(res.body.emailAvailable).toBe(false);
      const resend = await t.as(res.body.accessToken).post('/auth/resend-verification').expect(503);
      expect(resend.body.message).toMatch(/not set up/);
      await t.as(res.body.accessToken).get('/printers').expect(200);
    });

    it('sends a one-time 24 hour link on sign-up', async () => {
      const sent = mailOn();
      const res = await signUp('v1@test.local').expect(201);
      await account.settle();
      expect(sent.map((m) => m.to)).toEqual(['v1@test.local']);
      const row = await tokens.findOne({ userId: res.body.user.id, type: 'verify' }).lean();
      expect(row!.expiresAt.getTime() - Date.now()).toBeGreaterThan(23.9 * 3_600_000);
      const session = t.as(res.body.accessToken);
      expect((await session.get('/auth/me')).body).toMatchObject({ emailAvailable: true, user: { emailVerified: false } });
      await session.get('/printers').expect(200); // not blocked

      await session.post('/auth/resend-verification').expect(200);
      await post('/auth/verify-email', { token: tokenIn(sent[0].text) }).expect(400); // replaced
      await post('/auth/verify-email', { token: tokenIn(sent[1].text) }).expect(200);
      await post('/auth/verify-email', { token: tokenIn(sent[1].text) }).expect(400); // used
      expect((await session.get('/auth/me')).body.user.emailVerified).toBe(true);
      expect((await session.post('/auth/resend-verification').expect(200)).body.alreadyVerified).toBe(true);
      expect(sent).toHaveLength(2);
      await post('/auth/resend-verification').expect(401);
    });

    it('refuses an expired link, and admits when sending fails', async () => {
      const sent = mailOn();
      const res = await signUp('v2@test.local').expect(201);
      await account.settle();
      await tokens.updateOne({ userId: res.body.user.id, type: 'verify' }, { expiresAt: new Date(Date.now() - 1000) });
      await post('/auth/verify-email', { token: tokenIn(sent[0].text) }).expect(400);
      vi.spyOn(mail, 'send').mockResolvedValue(false);
      await t.as(res.body.accessToken).post('/auth/resend-verification').expect(502);
    });

    it('lets sign-up succeed even if the mail server is broken', async () => {
      mailOn();
      vi.spyOn(mail, 'send').mockRejectedValue(new Error('boom'));
      vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      await signUp('v3@test.local').expect(201);
    });
  });

  /* ================= rate limits ================= */

  describe('rate limits', () => {
    beforeAll(() => {
      process.env.RATE_LIMIT_ENABLED = 'true';
    });
    afterAll(() => {
      process.env.RATE_LIMIT_ENABLED = 'false';
    });

    let n = 0;
    /** A visitor address no other test has used. */
    const visitor = () => `198.51.${Math.floor(++n / 250)}.${(n % 250) + 1}`;
    const from = (ip: string, path: string, body: object = {}) => post(path, body).set('X-Forwarded-For', ip);

    /** `allowed` calls get through; the next one is refused with a friendly 429. */
    async function expectLimit(allowed: number, call: () => PromiseLike<{ status: number; body: any; headers: any }>) {
      for (let i = 0; i < allowed; i++) expect((await call()).status, `call ${i + 1} of ${allowed}`).not.toBe(429);
      const res = await call();
      expect(res.status).toBe(429);
      expect(res.body.message).toMatch(/^Too many attempts\. Please wait \d+ (seconds?|minutes) and try again\.$/);
      return res;
    }

    it('is off under tests unless asked for, and on otherwise', () => {
      const saved = { flag: process.env.RATE_LIMIT_ENABLED, env: process.env.NODE_ENV, vitest: process.env.VITEST };
      delete process.env.RATE_LIMIT_ENABLED;
      expect(rateLimitEnabled()).toBe(false);
      process.env.NODE_ENV = 'production';
      delete process.env.VITEST;
      expect(rateLimitEnabled()).toBe(true);
      Object.assign(process.env, { RATE_LIMIT_ENABLED: saved.flag, NODE_ENV: saved.env, VITEST: saved.vitest });
    });

    it('locks one email from one address after 5 wrong passwords, without locking the owner out elsewhere', async () => {
      process.env.RATE_LIMIT_ENABLED = 'false';
      const farm = await t.newFarm('Lockout');
      process.env.RATE_LIMIT_ENABLED = 'true';
      const bad = visitor();
      await expectLimit(5, () => from(bad, '/auth/login', { email: farm.email, password: 'wrong-pass' }));
      await from(bad, '/auth/login', { email: farm.email.toUpperCase(), password: PASSWORD }).expect(429);
      await from(visitor(), '/auth/login', { email: farm.email, password: PASSWORD }).expect(201);
    });

    it('does not count successful sign-ins against the lock', async () => {
      process.env.RATE_LIMIT_ENABLED = 'false';
      const farm = await t.newFarm('NoCount');
      process.env.RATE_LIMIT_ENABLED = 'true';
      const ip = visitor();
      for (let i = 0; i < 8; i++) await from(ip, '/auth/login', { email: farm.email, password: PASSWORD }).expect(201);
    });

    it('stops guessing one email from many addresses, the same for unknown emails', async () => {
      const guess = () => from(visitor(), '/auth/login', { email: 'no-such-person@test.local', password: 'guess-pass' });
      await expectLimit(30, guess);
    });

    it('limits sign-in attempts per address across emails, however the URL is written', async () => {
      const ip = visitor();
      let i = 0;
      await expectLimit(20, () => from(ip, '/auth/login', { email: `spray${++i}@test.local`, password: 'x' }));
      for (const path of ['/API/AUTH/LOGIN', '/api/auth/login/', '/api/Auth/Login?x=1']) {
        const res = await t.http().post(path).set('X-Forwarded-For', ip).send({ email: 'z@test.local', password: 'x' });
        expect(res.status, path).toBe(429);
        expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
      }
    });

    it.each([
      ['/auth/register', 5],
      ['/auth/forgot-password', 5],
      ['/auth/reset-password', 10],
      ['/auth/accept-invite', 10],
      ['/auth/invite-info', 20],
      ['/auth/verify-email', 20],
      ['/leads', 5],
    ])('limits %s', async (path, allowed) => {
      const ip = visitor();
      await expectLimit(allowed as number, () => from(ip, path as string));
      expect((await from(visitor(), path as string)).status).not.toBe(429);
    });

    it('limits the Bambu sign-in route without touching the printer files', async () => {
      process.env.RATE_LIMIT_ENABLED = 'false';
      const farm = await t.newFarm('Bambu');
      process.env.RATE_LIMIT_ENABLED = 'true';
      const ip = visitor();
      await expectLimit(10, () => farm.post('/printer-accounts/bambu/login', {}).set('X-Forwarded-For', ip));
    });

    it('sends at most 3 reset emails an hour to one address, answering the same', async () => {
      process.env.RATE_LIMIT_ENABLED = 'false';
      const farm = await t.newFarm('MailBomb');
      process.env.RATE_LIMIT_ENABLED = 'true';
      const sent = mailOn();
      const bodies = [];
      for (let i = 0; i < 6; i++) {
        bodies.push((await from(visitor(), '/auth/forgot-password', { email: farm.email }).expect(200)).body);
        await account.settle();
      }
      expect(sent).toHaveLength(3);
      expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
    });

    it('is generous for the screens that poll', async () => {
      process.env.RATE_LIMIT_ENABLED = 'false';
      const farm = await t.newFarm('Polling');
      process.env.RATE_LIMIT_ENABLED = 'true';
      const ip = visitor();
      const headers = { Authorization: `Bearer ${farm.token}`, 'X-Forwarded-For': ip };
      await expectLimitDefault(600, () => status('/auth/me', headers));
      expect(await status('/printers', headers)).toBe(200); // counted per route
    }, 60_000);

    /*
     * For tests with hundreds of calls: one kept-alive connection. A new
     * connection per call would use up the machine's ports and break test files
     * running alongside.
     */
    let base = '';
    async function status(path: string, headers: Record<string, string> = {}) {
      if (!base) {
        await t.app.listen(0, '127.0.0.1');
        base = await t.app.getUrl();
      }
      const res = await fetch(`${base}/api${path}`, { headers });
      await res.arrayBuffer();
      return res.status;
    }

    async function expectLimitDefault(allowed: number, call: () => PromiseLike<number>) {
      for (let i = 0; i < allowed; i++) {
        const got = await call();
        if (got !== 200) throw new Error(`call ${i + 1} answered ${got}`);
      }
      expect(await call()).toBe(429);
    }

    it('counts connectors by key, far above the usual limit', async () => {
      process.env.RATE_LIMIT_ENABLED = 'false';
      const farm = await t.newFarm('ConnLimit');
      const one = (await farm.post('/connectors', { name: 'PC one' }).expect(201)).body.key as string;
      const two = (await farm.post('/connectors', { name: 'PC two' }).expect(201)).body.key as string;
      process.env.RATE_LIMIT_ENABLED = 'true';
      const ip = visitor();
      const call = (key: string) => status('/connector/accounts', { 'x-connector-key': key, 'X-Forwarded-For': ip });
      await expectLimitDefault(1200, () => call(one));
      expect(await call(two)).toBe(200); // same address, its own allowance
    }, 120_000);

    it('never limits the health check', async () => {
      for (let i = 0; i < 650; i++) {
        const got = await status('/health');
        if (got !== 200) throw new Error(`health ${got}`);
      }
    }, 60_000);

    it('without a proxy secret: a forger cannot get past the ceiling of their real address', async () => {
      process.env.CLIENT_IP_HEADER = 'cf-connecting-ip';
      try {
        const real = '192.0.2.50';
        let i = 0;
        // a new made-up X-Forwarded-For every time; /leads allows 100 per real address
        await expectLimit(100, () =>
          post('/leads').set('CF-Connecting-IP', real).set('X-Forwarded-For', `10.9.${Math.floor(++i / 250)}.${i % 250}, ${real}`),
        );
        // someone else is unaffected
        expect((await post('/leads').set('CF-Connecting-IP', '192.0.2.51').set('X-Forwarded-For', '192.0.2.51')).status).toBe(400);
      } finally {
        delete process.env.CLIENT_IP_HEADER;
      }
    });

    it('with a proxy secret: forged addresses are ignored completely', async () => {
      process.env.CLIENT_IP_HEADER = 'cf-connecting-ip';
      process.env.PROXY_SHARED_SECRET = 'a-long-shared-secret';
      try {
        const real = '192.0.2.60';
        let i = 0;
        await expectLimit(5, () =>
          post('/leads')
            .set('CF-Connecting-IP', real)
            .set('X-Forwarded-For', `10.8.0.${++i}`)
            .set('x-lo-client-ip', `10.7.0.${i}`)
            .set('x-lo-proxy-secret', 'wrong'),
        );
        // through the website: the same proxy address, separate visitors
        const viaSite = (who: string) =>
          post('/leads').set('CF-Connecting-IP', '192.0.2.99').set('x-lo-proxy-secret', 'a-long-shared-secret').set('x-lo-client-ip', who);
        await expectLimit(5, () => viaSite('203.0.113.1'));
        expect((await viaSite('203.0.113.2')).status).toBe(400);
        // "uploads" skip that step on the website: they must not use up the allowance of other requests
        const bare = () => t.http().post('/api/leads').set('CF-Connecting-IP', '192.0.2.77');
        await expectLimit(5, () => bare().set('Content-Type', 'multipart/form-data; boundary=x').send('--x--'));
        expect((await bare().send({})).status).toBe(400);
      } finally {
        delete process.env.CLIENT_IP_HEADER;
        delete process.env.PROXY_SHARED_SECRET;
      }
    });

    it('reads addresses as described', () => {
      const req = (headers: Record<string, string>) => ({ headers, ip: '10.0.0.1' });
      expect(clientAddresses(req({}))).toEqual({ client: '10.0.0.1', peer: '10.0.0.1', verified: false });
      expect(clientAddresses(req({ 'x-forwarded-for': 'garbage, 1.1.1.1' })).client).toBe('10.0.0.1');
      // IPv6 visitors are grouped by /64, so rotating the low bits changes nothing
      const a = clientAddresses(req({ 'x-forwarded-for': '2001:db8:1:2::1' })).client;
      expect(clientAddresses(req({ 'x-forwarded-for': '2001:db8:1:2:ffff::9' })).client).toBe(a);
    });
  });
});
