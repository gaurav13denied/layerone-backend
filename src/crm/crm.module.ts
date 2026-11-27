import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { FilesModule } from '../files/files.js';
import { Tenant, TenantSchema, User, UserSchema } from '../schemas/index.js';
import { ClientNote, ClientNoteSchema, FollowUp, FollowUpSchema } from './client-page.schemas.js';
import { ClientPageService } from './client-page.service.js';
import {
  ClientDocumentsController,
  ClientNotesController,
  ClientPageController,
  FollowUpsController,
} from './client-page.js';
import { ClientsController, ItemsController } from './crm.js';
import {
  Client,
  ClientSchema,
  Contact,
  ContactSchema,
  Item,
  ItemSchema,
} from './crm.schemas.js';

/** Clients, their contacts, the shared item catalog and the client page (follow-ups, notes, timeline, documents). */
@Module({
  imports: [
    FilesModule,
    MongooseModule.forFeature([
      { name: Client.name, schema: ClientSchema },
      { name: Contact.name, schema: ContactSchema },
      { name: Item.name, schema: ItemSchema },
      { name: FollowUp.name, schema: FollowUpSchema },
      { name: ClientNote.name, schema: ClientNoteSchema },
      { name: Tenant.name, schema: TenantSchema },
      { name: User.name, schema: UserSchema },
    ]),
  ],
  controllers: [
    ClientsController,
    ItemsController,
    ClientPageController,
    FollowUpsController,
    ClientNotesController,
    ClientDocumentsController,
  ],
  providers: [ClientPageService],
  exports: [MongooseModule],
})
export class CrmModule {}
