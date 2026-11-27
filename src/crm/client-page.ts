import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { FileInterceptor } from '@nestjs/platform-express';
import { Transform } from 'class-transformer';
import { IsBoolean, IsMongoId, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { Model, Types, isValidObjectId } from 'mongoose';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { Role, TENANT_ROLES } from '../common/constants.js';
import { FilesService, MAX_FILE_BYTES, StoredFile, type UploadedBytes } from '../files/files.js';
import { type Oid, parseYmd, today, ymd } from '../orders/orders.core.js';
import { User } from '../schemas/index.js';
import { ClientNote, FollowUp } from './client-page.schemas.js';
import { CLIENT_FILE, CRM_EDIT, ClientPageService } from './client-page.service.js';
import { Client } from './crm.schemas.js';

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

class FollowUpDto {
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(200) title: string;
  @IsMongoId() ownerId: string;
  @Matches(YMD, { message: 'dueDate must be a date like 2026-11-27' }) dueDate: string;
}
class UpdateFollowUpDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(2) @MaxLength(200) title?: string;
  @IsOptional() @IsMongoId() ownerId?: string;
  @IsOptional() @Matches(YMD, { message: 'dueDate must be a date like 2026-11-27' }) dueDate?: string;
}
class NoteDto {
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(4000) text: string;
  @IsOptional() @IsBoolean() pinned?: boolean;
}
class UpdateNoteDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(4000) text?: string;
  @IsOptional() @IsBoolean() pinned?: boolean;
}

function dayFrom(value: string): Date {
  const d = parseYmd(value);
  if (Number.isNaN(d.getTime()) || ymd(d) !== value) throw new BadRequestException('Due date must be a real date');
  return d;
}

/** A whole number from the query string, within bounds. */
function whole(value: string | undefined, what: string, fallback: number, max: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new BadRequestException(`${what} must be a whole number from 1 to ${max}`);
  return n;
}

type Row<T> = T & { _id: unknown };

/* ====================================================================== */
/* The page itself: numbers at a glance and the activity timeline          */
/* ====================================================================== */

@Roles(...TENANT_ROLES)
@Controller('clients/:id')
export class ClientPageController {
  constructor(private readonly page: ClientPageService) {}

  /** At a glance, plus what this viewer may see and do on the page. */
  @Get('overview')
  async overview(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    const client = await this.page.client(me, id);
    return this.page.overview(me, client._id);
  }

  /** Newest first. page starts at 1; limit up to 100. */
  @Get('timeline')
  async timeline(@CurrentUser() me: AuthUser, @Param('id') id: string, @Query('page') page?: string, @Query('limit') limit?: string) {
    const client = await this.page.client(me, id);
    return this.page.timeline(me, client._id, whole(page, 'page', 1, 10_000), whole(limit, 'limit', 25, 100));
  }
}

/* ====================================================================== */
/* Follow-ups                                                             */
/* ====================================================================== */

@Roles(...TENANT_ROLES)
@Controller()
export class FollowUpsController {
  constructor(
    private readonly page: ClientPageService,
    @InjectModel(FollowUp.name) private readonly followUps: Model<FollowUp>,
    @InjectModel(Client.name) private readonly clients: Model<Client>,
    @InjectModel(User.name) private readonly users: Model<User>,
  ) {}

  private async views(me: AuthUser, rows: Row<FollowUp>[]) {
    const tenantId = me.tenantId!;
    const [people, clients] = await Promise.all([
      this.page.people(tenantId, rows.flatMap((f) => [f.ownerId, f.doneBy])),
      rows.length ? this.clients.find({ tenantId, _id: { $in: rows.map((f) => f.clientId) } }).select('name').lean() : [],
    ]);
    const clientName = new Map(clients.map((c) => [String(c._id), c.name]));
    const now = today().getTime();
    const edit = CRM_EDIT.includes(me.role);
    return rows.map((f) => ({
      id: String(f._id),
      clientId: String(f.clientId),
      client: clientName.get(String(f.clientId)) ?? '',
      title: f.title,
      ownerId: String(f.ownerId),
      ownerName: people.get(String(f.ownerId)) ?? 'Former team member',
      dueDate: ymd(f.dueDate),
      done: !!f.doneAt,
      doneAt: f.doneAt,
      doneBy: f.doneBy ? (people.get(String(f.doneBy)) ?? 'Former team member') : '',
      overdue: !f.doneAt && f.dueDate.getTime() < now,
      dueToday: !f.doneAt && f.dueDate.getTime() === now,
      /** Owner and manager, or the person it is assigned to. */
      canComplete: edit || String(f.ownerId) === me.id,
      createdAt: f.createdAt,
    }));
  }

  private async own(me: AuthUser, id: string) {
    await this.page.gate(me);
    const doc = isValidObjectId(id) ? await this.followUps.findOne({ _id: id, tenantId: me.tenantId }) : null;
    if (!doc) throw new NotFoundException('Follow-up not found');
    return doc;
  }

  /** An active person of this farm; anyone else does not exist here. */
  private async teamMember(tenantId: Oid, id: string) {
    const user = await this.users.findOne({ _id: id, tenantId }).select('active').lean();
    if (!user) throw new NotFoundException('Team member not found');
    if (!user.active) throw new BadRequestException('That team member is switched off. Pick someone else.');
    return user._id;
  }

  private async one(me: AuthUser, doc: { toObject(): unknown }) {
    return (await this.views(me, [doc.toObject() as Row<FollowUp>]))[0];
  }

  /** Who a follow-up can be given to. (The team screen itself is for the owner only.) */
  @Roles(...CRM_EDIT)
  @Get('crm/team')
  async team(@CurrentUser() me: AuthUser) {
    await this.page.gate(me);
    const users = await this.users.find({ tenantId: me.tenantId, active: true }).select('name role').sort({ name: 1 }).lean();
    return users.map((u) => ({ id: String(u._id), name: u.name, role: u.role }));
  }

  /** My follow-ups that are due today or overdue, oldest first; `upcoming` counts the later ones. */
  @Get('follow-ups/mine')
  async mine(@CurrentUser() me: AuthUser) {
    await this.page.gate(me);
    const tenantId = me.tenantId!;
    const filter = { tenantId, ownerId: new Types.ObjectId(me.id), doneAt: null };
    const [due, upcoming] = await Promise.all([
      this.followUps.find({ ...filter, dueDate: { $lte: today() } }).sort({ dueDate: 1, createdAt: 1 }).limit(200).lean(),
      this.followUps.countDocuments({ ...filter, dueDate: { $gt: today() } }),
    ]);
    return { today: ymd(today()), due: await this.views(me, due), upcoming };
  }

  /** To do first (earliest due on top), then done (latest first). */
  @Get('clients/:id/follow-ups')
  async list(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    const client = await this.page.client(me, id);
    const rows = await this.followUps.find({ tenantId: me.tenantId, clientId: client._id }).lean();
    rows.sort((a, b) =>
      Number(!!a.doneAt) - Number(!!b.doneAt) ||
      (a.doneAt && b.doneAt ? b.doneAt.getTime() - a.doneAt.getTime() : a.dueDate.getTime() - b.dueDate.getTime()) ||
      a.createdAt.getTime() - b.createdAt.getTime());
    return this.views(me, rows);
  }

  @Roles(...CRM_EDIT)
  @Post('clients/:id/follow-ups')
  async create(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: FollowUpDto) {
    const client = await this.page.client(me, id);
    const ownerId = await this.teamMember(me.tenantId!, dto.ownerId);
    const doc = await this.followUps.create({
      tenantId: me.tenantId!,
      clientId: client._id,
      title: dto.title,
      ownerId,
      dueDate: dayFrom(dto.dueDate),
      createdBy: new Types.ObjectId(me.id),
    });
    return this.one(me, doc);
  }

  @Roles(...CRM_EDIT)
  @Patch('follow-ups/:id')
  async update(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UpdateFollowUpDto) {
    const doc = await this.own(me, id);
    if (dto.title !== undefined) doc.title = dto.title;
    if (dto.dueDate !== undefined) doc.dueDate = dayFrom(dto.dueDate);
    // keeping the same person is fine even if they were switched off since
    if (dto.ownerId !== undefined && dto.ownerId !== String(doc.ownerId)) {
      doc.ownerId = await this.teamMember(me.tenantId!, dto.ownerId);
    }
    await doc.save();
    return this.one(me, doc);
  }

  /** Owner and manager, or the assigned person for their own. */
  @Post('follow-ups/:id/done')
  async done(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    const doc = await this.own(me, id);
    if (!CRM_EDIT.includes(me.role) && String(doc.ownerId) !== me.id) {
      throw new ForbiddenException('Only the person it is assigned to, a manager or the owner can mark this done');
    }
    // a second tap keeps who did it first
    if (!doc.doneAt) {
      doc.doneAt = new Date();
      doc.doneBy = new Types.ObjectId(me.id);
      await doc.save();
    }
    return this.one(me, doc);
  }

  @Roles(...CRM_EDIT)
  @Post('follow-ups/:id/reopen')
  async reopen(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    const doc = await this.own(me, id);
    doc.doneAt = null;
    doc.doneBy = null;
    await doc.save();
    return this.one(me, doc);
  }

  @Roles(...CRM_EDIT)
  @Delete('follow-ups/:id')
  async remove(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await (await this.own(me, id)).deleteOne();
    return { ok: true };
  }
}

/* ====================================================================== */
/* Notes                                                                  */
/* ====================================================================== */

@Roles(...TENANT_ROLES)
@Controller()
export class ClientNotesController {
  constructor(
    private readonly page: ClientPageService,
    @InjectModel(ClientNote.name) private readonly notes: Model<ClientNote>,
  ) {}

  /** A writer may change their own notes; the owner may change any. */
  private canChange(me: AuthUser, note: { authorId: unknown }) {
    return me.role === Role.TenantAdmin || (CRM_EDIT.includes(me.role) && String(note.authorId) === me.id);
  }

  private async views(me: AuthUser, rows: Row<ClientNote>[]) {
    const people = await this.page.people(me.tenantId!, rows.map((n) => n.authorId));
    return rows.map((n) => ({
      id: String(n._id),
      clientId: String(n.clientId),
      text: n.text,
      pinned: n.pinned,
      authorId: String(n.authorId),
      author: people.get(String(n.authorId)) ?? 'Former team member',
      createdAt: n.createdAt,
      editedAt: n.editedAt,
      canChange: this.canChange(me, n),
    }));
  }

  private async own(me: AuthUser, id: string) {
    await this.page.gate(me);
    const doc = isValidObjectId(id) ? await this.notes.findOne({ _id: id, tenantId: me.tenantId }) : null;
    if (!doc) throw new NotFoundException('Note not found');
    if (!this.canChange(me, doc)) throw new ForbiddenException('Only the person who wrote a note, or the owner, can change it');
    return doc;
  }

  /** Pinned on top, then newest first. */
  @Get('clients/:id/notes')
  async list(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    const client = await this.page.client(me, id);
    const rows = await this.notes.find({ tenantId: me.tenantId, clientId: client._id }).sort({ pinned: -1, createdAt: -1, _id: -1 }).lean();
    return this.views(me, rows);
  }

  @Roles(...CRM_EDIT)
  @Post('clients/:id/notes')
  async create(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: NoteDto) {
    const client = await this.page.client(me, id);
    const doc = await this.notes.create({
      tenantId: me.tenantId!,
      clientId: client._id,
      text: dto.text,
      pinned: dto.pinned ?? false,
      authorId: new Types.ObjectId(me.id),
    });
    return (await this.views(me, [doc.toObject()]))[0];
  }

  @Roles(...CRM_EDIT)
  @Patch('client-notes/:id')
  async update(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UpdateNoteDto) {
    const doc = await this.own(me, id);
    if (dto.text !== undefined && dto.text !== doc.text) {
      doc.text = dto.text;
      doc.editedAt = new Date();
    }
    if (dto.pinned !== undefined) doc.pinned = dto.pinned;
    await doc.save();
    return (await this.views(me, [doc.toObject()]))[0];
  }

  @Roles(...CRM_EDIT)
  @Delete('client-notes/:id')
  async remove(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    await (await this.own(me, id)).deleteOne();
    return { ok: true };
  }
}

/* ====================================================================== */
/* Documents                                                              */
/* ====================================================================== */

/** Files kept with a client. The shared FilesService checks type and size; this checks who and whose. */
@Roles(...TENANT_ROLES)
@Controller('clients/:id/documents')
export class ClientDocumentsController {
  constructor(
    private readonly page: ClientPageService,
    private readonly files: FilesService,
    @InjectModel(StoredFile.name) private readonly stored: Model<StoredFile>,
  ) {}

  @Get()
  async list(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    const client = await this.page.client(me, id);
    const [rows, uploaders] = await Promise.all([
      this.files.list(me.tenantId!, CLIENT_FILE, client._id),
      this.stored.find({ tenantId: me.tenantId, ownerType: CLIENT_FILE, ownerId: client._id as never }).select('uploadedBy').lean(),
    ]);
    const by = new Map(uploaders.map((f) => [String(f._id), f.uploadedBy]));
    const people = await this.page.people(me.tenantId!, [...by.values()]);
    return rows.map((f) => ({ ...f, uploadedBy: people.get(String(by.get(f.id))) ?? '' }));
  }

  @Roles(...CRM_EDIT)
  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FILE_BYTES, files: 1 } }))
  async upload(@CurrentUser() me: AuthUser, @Param('id') id: string, @UploadedFile() file?: UploadedBytes) {
    const client = await this.page.client(me, id);
    const saved = await this.files.save(me.tenantId!, CLIENT_FILE, client._id, file, me.id);
    return { ...saved, uploadedBy: me.name };
  }

  @Get(':docId')
  async download(@CurrentUser() me: AuthUser, @Param('id') id: string, @Param('docId') docId: string) {
    const client = await this.page.client(me, id);
    return this.files.download(me.tenantId!, CLIENT_FILE, client._id, docId);
  }

  @Roles(...CRM_EDIT)
  @Delete(':docId')
  async remove(@CurrentUser() me: AuthUser, @Param('id') id: string, @Param('docId') docId: string) {
    const client = await this.page.client(me, id);
    return this.files.remove(me.tenantId!, CLIENT_FILE, client._id, docId);
  }
}
