import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { configureApp } from '../src/security/configure-app.js';

/**
 * Shared harness for every e2e / regression test.
 *
 *   const t = await bootApp();           // in beforeAll
 *   const farm = await t.newFarm('A');   // a fresh tenant + its admin token
 *   await farm.post('/clients', {...}).expect(201);
 *   await t.close();                     // in afterAll
 *
 * Each test file gets its own throw-away MongoDB, so files can run in
 * parallel and never touch the development database.
 */
export const SUPER = { email: 'super@test.local', password: 'super-test-pass' };

let seq = 0;

export async function bootApp() {
  const mongo = await MongoMemoryServer.create();
  process.env.MONGODB_URI = mongo.getUri('layerone_test');
  process.env.JWT_SECRET = 'test-secret';
  process.env.TOKEN_ENC_KEY = 'test-enc-key';
  process.env.SEED_DEMO = 'false';
  process.env.SUPER_ADMIN_EMAIL = SUPER.email;
  process.env.SUPER_ADMIN_PASSWORD = SUPER.password;
  // rate limits are off unless a test file sets this to 'true' before bootApp()
  process.env.RATE_LIMIT_ENABLED ??= 'false';

  const { AppModule } = await import('../src/app.module.js');
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
  const app: INestApplication = moduleRef.createNestApplication({ rawBody: true });
  // keep in step with src/main.ts
  app.setGlobalPrefix('api');
  configureApp(app);
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  await app.init();
  const http = () => request(app.getHttpServer());

  /** Calls bound to one bearer token. Paths are relative to /api. */
  const as = (token: string) => ({
    token,
    get: (path: string) => http().get(`/api${path}`).set('Authorization', `Bearer ${token}`),
    post: (path: string, body?: object) => http().post(`/api${path}`).set('Authorization', `Bearer ${token}`).send(body),
    put: (path: string, body?: object) => http().put(`/api${path}`).set('Authorization', `Bearer ${token}`).send(body),
    patch: (path: string, body?: object) => http().patch(`/api${path}`).set('Authorization', `Bearer ${token}`).send(body),
    del: (path: string) => http().delete(`/api${path}`).set('Authorization', `Bearer ${token}`),
  });

  async function login(email: string, password: string) {
    const res = await http().post('/api/auth/login').send({ email, password }).expect(201);
    return as(res.body.accessToken as string);
  }

  /** Registers a new farm; returns calls as its tenant admin plus ids. */
  async function newFarm(name = 'Farm') {
    const n = ++seq;
    const email = `owner${n}-${Date.now()}@test.local`;
    const password = 'farm-test-pass';
    const res = await http()
      .post('/api/auth/register')
      .send({ farmName: `${name} ${n}`, name: `Owner ${n}`, email, password })
      .expect(201);
    return {
      ...as(res.body.accessToken as string),
      email,
      password,
      tenantId: res.body.tenant.id as string,
      userId: res.body.user.id as string,
      /** Adds a team member with the given role and returns calls as them. */
      async member(role: 'manager' | 'operator' | 'packer' | 'accountant') {
        const mEmail = `${role}${++seq}-${Date.now()}@test.local`;
        await as(res.body.accessToken).post('/users', { name: `${role} ${seq}`, email: mEmail, role, password }).expect(201);
        return login(mEmail, password);
      },
    };
  }

  return {
    app,
    http,
    as,
    login,
    newFarm,
    superAdmin: () => login(SUPER.email, SUPER.password),
    async close() {
      await app.close();
      await mongo.stop();
    },
  };
}
