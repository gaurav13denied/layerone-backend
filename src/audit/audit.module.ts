import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { MongooseModule } from '@nestjs/mongoose';
import { AuditInterceptor } from './audit.interceptor.js';
import { AuditEntry, AuditEntrySchema } from './audit.schemas.js';
import { AuditService } from './audit.service.js';
import { AuditController } from './audit.js';

/** The change history: a global interceptor writes it, the farm's owner reads it. */
@Module({
  imports: [MongooseModule.forFeature([{ name: AuditEntry.name, schema: AuditEntrySchema }])],
  controllers: [AuditController],
  providers: [AuditService, { provide: APP_INTERCEPTOR, useClass: AuditInterceptor }],
  exports: [MongooseModule, AuditService],
})
export class AuditModule {}
