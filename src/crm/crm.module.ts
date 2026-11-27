import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ClientsController, ItemsController } from './crm.js';
import {
  Client,
  ClientSchema,
  Contact,
  ContactSchema,
  Item,
  ItemSchema,
} from './crm.schemas.js';

/** Clients, their contacts, and the shared item catalog. */
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Client.name, schema: ClientSchema },
      { name: Contact.name, schema: ContactSchema },
      { name: Item.name, schema: ItemSchema },
    ]),
  ],
  controllers: [ClientsController, ItemsController],
  exports: [MongooseModule],
})
export class CrmModule {}
