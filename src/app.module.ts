import { Logger, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { MongooseModule } from '@nestjs/mongoose';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { AdminController } from './admin/admin.js';
import { AppController } from './app.controller.js';
import { AuthController, AuthService } from './auth/auth.js';
import { AuthGuard } from './common/auth.guard.js';
import { DashboardController } from './dashboard/dashboard.js';
import { CrmModule } from './crm/crm.module.js';
import { OrdersModule } from './orders/orders.module.js';
import { FilamentModule } from './filament/filament.module.js';
import { SettingsModule } from './settings/settings.module.js';
import { BillingModule } from './billing/billing.module.js';
import { PlanModule } from './plan/plan.module.js';
import { ShopModule } from './shop/shop.module.js';
import { WhatsappModule } from './whatsapp/whatsapp.module.js';
import { CalendarModule } from './calendar/calendar.module.js';
import { ReportsModule } from './reports/reports.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { PrintersModule } from './printers/printers.js';
import { LeadsController } from './leads/leads.js';
import {
  Lead,
  LeadSchema,
  Notification,
  NotificationSchema,
  Tenant,
  TenantSchema,
  User,
  UserSchema,
} from './schemas/index.js';
import { SeedService } from './seed/seed.service.js';
import { UsersController } from './users/users.js';

/**
 * MONGODB_URI set  -> connect to it (MongoDB Atlas free tier, or any MongoDB).
 * MONGODB_URI empty -> development only: start an embedded MongoDB that keeps
 *                      its data in backend/.data, so nothing has to be installed.
 */
async function mongoUri(): Promise<string> {
  if (process.env.MONGODB_URI) return process.env.MONGODB_URI;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('MONGODB_URI is required in production');
  }
  const { MongoMemoryServer } = await import('mongodb-memory-server');
  const dbPath = join(process.cwd(), '.data', 'mongo');
  mkdirSync(dbPath, { recursive: true });
  const server = await MongoMemoryServer.create({
    instance: { dbPath, storageEngine: 'wiredTiger', dbName: 'layerone', port: 27027 },
  });
  new Logger('Mongo').warn(
    `MONGODB_URI is empty: using embedded dev MongoDB at ${server.getUri()} (data in .data/mongo)`,
  );
  return server.getUri('layerone');
}

@Module({
  imports: [
    MongooseModule.forRootAsync({ useFactory: async () => ({ uri: await mongoUri() }) }),
    MongooseModule.forFeature([
      { name: Tenant.name, schema: TenantSchema },
      { name: User.name, schema: UserSchema },
      { name: Notification.name, schema: NotificationSchema },
      { name: Lead.name, schema: LeadSchema },
    ]),
    PrintersModule,
    CrmModule,
    OrdersModule,
    FilamentModule,
    SettingsModule,
    BillingModule,
    PlanModule,
    ShopModule,
    WhatsappModule,
    CalendarModule,
    ReportsModule,
    NotificationsModule,
    JwtModule.registerAsync({
      global: true,
      useFactory: () => {
        const secret = process.env.JWT_SECRET;
        if (!secret) throw new Error('JWT_SECRET is required (see .env.example)');
        return {
          secret,
          signOptions: { expiresIn: (process.env.JWT_EXPIRES_IN ?? '7d') as never },
        };
      },
    }),
  ],
  controllers: [
    AppController,
    AuthController,
    AdminController,
    UsersController,
    DashboardController,
    LeadsController,
  ],
  providers: [AuthService, SeedService, { provide: APP_GUARD, useClass: AuthGuard }],
})
export class AppModule {}
