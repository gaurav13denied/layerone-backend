import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import {
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';
import { Model, isValidObjectId } from 'mongoose';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { Role, TENANT_ROLES } from '../common/constants.js';
import { Client, Contact, Item } from './crm.schemas.js';

/** Who may change CRM data; every tenant role may read it. */
const WRITERS = [Role.TenantAdmin, Role.Manager];

class ClientDto {
  @IsString() @MinLength(2) @MaxLength(120) name: string;
  @IsOptional() @IsString() @MaxLength(160) legalName?: string;
  @IsOptional() @IsString() @MaxLength(15) gstin?: string;
  @IsOptional() @IsString() @MaxLength(60) state?: string;
  @IsOptional() @IsString() @MaxLength(500) billingAddress?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) @MaxLength(500, { each: true })
  shippingAddresses?: string[];
  @IsOptional() @IsIn(['small', 'bulk']) defaultOrderType?: string;
  @IsOptional() @IsInt() @Min(0) @Max(365) paymentTermsDays?: number;
  @IsOptional() @IsArray() @IsString({ each: true }) @MaxLength(40, { each: true }) tags?: string[];
  @IsOptional() @IsString() @MaxLength(120) source?: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
}

class UpdateClientDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(120) name?: string;
  @IsOptional() @IsString() @MaxLength(160) legalName?: string;
  @IsOptional() @IsString() @MaxLength(15) gstin?: string;
  @IsOptional() @IsString() @MaxLength(60) state?: string;
  @IsOptional() @IsString() @MaxLength(500) billingAddress?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) @MaxLength(500, { each: true })
  shippingAddresses?: string[];
  @IsOptional() @IsIn(['small', 'bulk']) defaultOrderType?: string;
  @IsOptional() @IsInt() @Min(0) @Max(365) paymentTermsDays?: number;
  @IsOptional() @IsArray() @IsString({ each: true }) @MaxLength(40, { each: true }) tags?: string[];
  @IsOptional() @IsString() @MaxLength(120) source?: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}

class ContactDto {
  @IsString() @MinLength(2) @MaxLength(80) name: string;
  @IsOptional() @IsString() @MaxLength(60) role?: string;
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
  @IsOptional() @IsBoolean() whatsappOptIn?: boolean;
  @IsOptional() @IsBoolean() receivesUpdates?: boolean;
  @IsOptional() @IsBoolean() receivesBills?: boolean;
}

class UpdateContactDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(80) name?: string;
  @IsOptional() @IsString() @MaxLength(60) role?: string;
  @IsOptional() @IsString() @MaxLength(20) phone?: string;
  @IsOptional() @IsBoolean() whatsappOptIn?: boolean;
  @IsOptional() @IsBoolean() receivesUpdates?: boolean;
  @IsOptional() @IsBoolean() receivesBills?: boolean;
}

class ItemDto {
  @IsString() @MinLength(2) @MaxLength(120) name: string;
  @IsOptional() @IsArray() @IsString({ each: true }) @MaxLength(40, { each: true }) variants?: string[];
  @IsOptional() @IsArray() @IsString({ each: true }) @MaxLength(80, { each: true }) aliases?: string[];
  /** Empty string or null = shared item. */
  @IsOptional() @IsString() clientId?: string | null;
  @IsOptional() @IsString() @MaxLength(12) hsn?: string;
}

class UpdateItemDto {
  @IsOptional() @IsString() @MinLength(2) @MaxLength(120) name?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) @MaxLength(40, { each: true }) variants?: string[];
  @IsOptional() @IsArray() @IsString({ each: true }) @MaxLength(80, { each: true }) aliases?: string[];
  @IsOptional() @IsString() clientId?: string | null;
  @IsOptional() @IsString() @MaxLength(12) hsn?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}

/** Trims, drops blanks and removes case-insensitive duplicates. */
function cleanList(list: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    const v = raw.trim();
    if (v && !seen.has(v.toLowerCase())) {
      seen.add(v.toLowerCase());
      out.push(v);
    }
  }
  return out;
}

/** Drops undefined keys so a PATCH only touches what was sent. */
function defined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function clientFields(dto: ClientDto | UpdateClientDto) {
  return defined({
    ...dto,
    name: dto.name?.trim(),
    shippingAddresses: dto.shippingAddresses && cleanList(dto.shippingAddresses),
    tags: dto.tags && cleanList(dto.tags),
  });
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

@Roles(...TENANT_ROLES)
@Controller()
export class ClientsController {
  constructor(
    @InjectModel(Client.name) private readonly clients: Model<Client>,
    @InjectModel(Contact.name) private readonly contacts: Model<Contact>,
  ) {}

  private clientView(c: Client & { _id: unknown }, contactCount = 0) {
    return {
      id: String(c._id),
      name: c.name,
      legalName: c.legalName,
      gstin: c.gstin,
      state: c.state,
      billingAddress: c.billingAddress,
      shippingAddresses: c.shippingAddresses,
      defaultOrderType: c.defaultOrderType,
      paymentTermsDays: c.paymentTermsDays,
      tags: c.tags,
      source: c.source,
      notes: c.notes,
      active: c.active,
      createdAt: c.createdAt,
      contactCount,
    };
  }

  private contactView(c: Contact & { _id: unknown }) {
    return {
      id: String(c._id),
      clientId: String(c.clientId),
      name: c.name,
      role: c.role,
      phone: c.phone,
      whatsappOptIn: c.whatsappOptIn,
      receivesUpdates: c.receivesUpdates,
      receivesBills: c.receivesBills,
    };
  }

  private async ownClient(me: AuthUser, id: string) {
    const client = isValidObjectId(id)
      ? await this.clients.findOne({ _id: id, tenantId: me.tenantId })
      : null;
    if (!client) throw new NotFoundException('Client not found');
    return client;
  }

  private async ownContact(me: AuthUser, id: string) {
    const contact = isValidObjectId(id)
      ? await this.contacts.findOne({ _id: id, tenantId: me.tenantId })
      : null;
    if (!contact) throw new NotFoundException('Contact not found');
    return contact;
  }

  private async assertNameFree(me: AuthUser, name: string, exceptId?: string) {
    const clash = await this.clients.exists({
      tenantId: me.tenantId!,
      name: new RegExp(`^${escapeRegex(name.trim())}$`, 'i'),
      ...(exceptId ? { _id: { $ne: exceptId } } : {}),
    });
    if (clash) throw new ConflictException('A client with this name already exists');
  }

  @Get('clients')
  async list(@CurrentUser() me: AuthUser) {
    const [clients, counts] = await Promise.all([
      this.clients.find({ tenantId: me.tenantId }).sort({ name: 1 }).lean(),
      this.contacts.aggregate<{ _id: unknown; n: number }>([
        { $match: { tenantId: me.tenantId } },
        { $group: { _id: '$clientId', n: { $sum: 1 } } },
      ]),
    ]);
    const byClient = new Map(counts.map((c) => [String(c._id), c.n]));
    return clients.map((c) => this.clientView(c, byClient.get(String(c._id)) ?? 0));
  }

  @Roles(...WRITERS)
  @Post('clients')
  async create(@CurrentUser() me: AuthUser, @Body() dto: ClientDto) {
    await this.assertNameFree(me, dto.name);
    const client = await this.clients.create({ ...clientFields(dto), tenantId: me.tenantId! });
    return this.clientView(client.toObject());
  }

  @Get('clients/:id')
  async one(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    const client = await this.ownClient(me, id);
    const contacts = await this.contacts
      .find({ tenantId: me.tenantId, clientId: client._id })
      .sort({ createdAt: 1 })
      .lean();
    return {
      ...this.clientView(client.toObject(), contacts.length),
      contacts: contacts.map((c) => this.contactView(c)),
    };
  }

  @Roles(...WRITERS)
  @Patch('clients/:id')
  async update(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UpdateClientDto) {
    const client = await this.ownClient(me, id);
    if (dto.name && dto.name.trim().toLowerCase() !== client.name.toLowerCase()) {
      await this.assertNameFree(me, dto.name, id);
    }
    client.set(clientFields(dto));
    await client.save();
    const contactCount = await this.contacts.countDocuments({
      tenantId: me.tenantId!,
      clientId: client._id,
    });
    return this.clientView(client.toObject(), contactCount);
  }

  @Roles(...WRITERS)
  @Post('clients/:id/contacts')
  async addContact(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: ContactDto) {
    const client = await this.ownClient(me, id);
    const contact = await this.contacts.create({
      ...defined(dto),
      name: dto.name.trim(),
      tenantId: me.tenantId!,
      clientId: client._id,
    });
    return this.contactView(contact.toObject());
  }

  @Roles(...WRITERS)
  @Patch('contacts/:id')
  async updateContact(
    @CurrentUser() me: AuthUser,
    @Param('id') id: string,
    @Body() dto: UpdateContactDto,
  ) {
    const contact = await this.ownContact(me, id);
    contact.set(defined({ ...dto, name: dto.name?.trim() }));
    await contact.save();
    return this.contactView(contact.toObject());
  }

  @Roles(...WRITERS)
  @Delete('contacts/:id')
  async removeContact(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    const contact = await this.ownContact(me, id);
    await contact.deleteOne();
    return { ok: true };
  }
}

@Roles(...TENANT_ROLES)
@Controller('items')
export class ItemsController {
  constructor(
    @InjectModel(Item.name) private readonly items: Model<Item>,
    @InjectModel(Client.name) private readonly clients: Model<Client>,
  ) {}

  private view(i: Item & { _id: unknown }, clientName: string | null = null) {
    return {
      id: String(i._id),
      name: i.name,
      variants: i.variants,
      aliases: i.aliases,
      clientId: i.clientId ? String(i.clientId) : null,
      clientName,
      hsn: i.hsn,
      active: i.active,
    };
  }

  /** '' / null -> shared item; otherwise must be one of this tenant's clients. */
  private async resolveClient(me: AuthUser, clientId: string | null | undefined) {
    if (!clientId) return null;
    const client = isValidObjectId(clientId)
      ? await this.clients.findOne({ _id: clientId, tenantId: me.tenantId }).select('name').lean()
      : null;
    if (!client) throw new NotFoundException('Client not found');
    return client;
  }

  private async assertNameFree(me: AuthUser, name: string, exceptId?: string) {
    const clash = await this.items.exists({
      tenantId: me.tenantId!,
      name: new RegExp(`^${escapeRegex(name.trim())}$`, 'i'),
      ...(exceptId ? { _id: { $ne: exceptId } } : {}),
    });
    if (clash) throw new ConflictException('An item with this name already exists');
  }

  @Get()
  async list(@CurrentUser() me: AuthUser) {
    const [items, clients] = await Promise.all([
      this.items.find({ tenantId: me.tenantId }).sort({ name: 1 }).lean(),
      this.clients.find({ tenantId: me.tenantId }).select('name').lean(),
    ]);
    const names = new Map(clients.map((c) => [String(c._id), c.name]));
    return items.map((i) => this.view(i, i.clientId ? (names.get(String(i.clientId)) ?? null) : null));
  }

  @Roles(...WRITERS)
  @Post()
  async create(@CurrentUser() me: AuthUser, @Body() dto: ItemDto) {
    await this.assertNameFree(me, dto.name);
    const client = await this.resolveClient(me, dto.clientId);
    const item = await this.items.create({
      tenantId: me.tenantId!,
      name: dto.name.trim(),
      variants: cleanList(dto.variants ?? []),
      aliases: cleanList(dto.aliases ?? []),
      clientId: client?._id ?? null,
      hsn: dto.hsn ?? '',
    });
    return this.view(item.toObject(), client?.name ?? null);
  }

  @Roles(...WRITERS)
  @Patch(':id')
  async update(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UpdateItemDto) {
    const item = isValidObjectId(id)
      ? await this.items.findOne({ _id: id, tenantId: me.tenantId })
      : null;
    if (!item) throw new NotFoundException('Item not found');
    if (dto.name && dto.name.trim().toLowerCase() !== item.name.toLowerCase()) {
      await this.assertNameFree(me, dto.name, id);
    }
    if (dto.name) item.name = dto.name.trim();
    if (dto.variants) item.variants = cleanList(dto.variants);
    if (dto.aliases) item.aliases = cleanList(dto.aliases);
    if (dto.hsn !== undefined) item.hsn = dto.hsn;
    if (dto.active !== undefined) item.active = dto.active;
    if (dto.clientId !== undefined) {
      const client = await this.resolveClient(me, dto.clientId);
      item.set('clientId', client?._id ?? null);
    }
    await item.save();
    const owner = item.clientId
      ? await this.clients.findById(item.clientId).select('name').lean()
      : null;
    return this.view(item.toObject(), owner?.name ?? null);
  }
}
