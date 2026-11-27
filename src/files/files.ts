import { BadRequestException, Injectable, Module, NotFoundException, StreamableFile } from '@nestjs/common';
import { InjectModel, MongooseModule, Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Model, Schema as MSchema, Types, isValidObjectId } from 'mongoose';

/*
 * Shared storage for small documents (purchase order photos / PDFs, client
 * documents). Kept in MongoDB because the host's disk is wiped on every
 * deploy and no object storage account exists yet. Limits keep the free
 * database from filling up. Access control belongs to the area that links a
 * file: it checks role and module, then calls this service with its tenant.
 */
export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_TENANT_BYTES = 100 * 1024 * 1024;

@Schema({ timestamps: true })
export class StoredFile {
  @Prop({ type: MSchema.Types.ObjectId, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  /** What it is attached to, e.g. ownerType 'order' | 'client'. */
  @Prop({ type: String, required: true }) ownerType: string;
  @Prop({ type: MSchema.Types.ObjectId, required: true }) ownerId: Types.ObjectId;
  @Prop({ type: String, required: true }) name: string;
  @Prop({ type: String, required: true }) mimeType: string;
  @Prop({ type: Number, required: true }) size: number;
  @Prop({ type: Buffer, required: true, select: false }) data: Buffer;
  @Prop({ type: MSchema.Types.ObjectId, ref: 'User' }) uploadedBy?: Types.ObjectId;
  createdAt: Date;
}
export const StoredFileSchema = SchemaFactory.createForClass(StoredFile);
StoredFileSchema.index({ tenantId: 1, ownerType: 1, ownerId: 1 });

/** The file type is decided from the bytes, never from what the browser claims. */
export function sniffType(b: Buffer): string | null {
  if (b.subarray(0, 5).toString() === '%PDF-') return 'application/pdf';
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 4).toString() === 'RIFF' && b.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}

/** What multer gives a controller using FileInterceptor('file'). */
export interface UploadedBytes {
  originalname: string;
  buffer: Buffer;
  size: number;
}

@Injectable()
export class FilesService {
  constructor(@InjectModel(StoredFile.name) private readonly files: Model<StoredFile>) {}

  private view(f: StoredFile & { _id: unknown }) {
    return { id: String(f._id), name: f.name, mimeType: f.mimeType, size: f.size, createdAt: f.createdAt };
  }

  async save(
    tenantId: Types.ObjectId,
    ownerType: string,
    ownerId: Types.ObjectId | string,
    file: UploadedBytes | undefined,
    userId?: string,
  ) {
    if (!file?.buffer?.length) throw new BadRequestException('Choose a file to upload');
    if (file.buffer.length > MAX_FILE_BYTES) throw new BadRequestException('Files can be at most 5 MB');
    const mimeType = sniffType(file.buffer);
    if (!mimeType) throw new BadRequestException('Only PDF, PNG, JPG or WEBP files can be uploaded');
    const [used] = await this.files.aggregate<{ n: number }>([
      { $match: { tenantId } },
      { $group: { _id: null, n: { $sum: '$size' } } },
    ]);
    if ((used?.n ?? 0) + file.buffer.length > MAX_TENANT_BYTES) {
      throw new BadRequestException('This farm has used its 100 MB of file space');
    }
    // multer reads the name as latin1; keep it readable and free of path or control characters
    const name =
      Buffer.from(file.originalname, 'latin1').toString('utf8').replace(/[\\/\u0000-\u001f"]/g, '_').slice(-120) || 'file';
    const doc = await this.files.create({
      tenantId, ownerType, ownerId, name, mimeType, size: file.buffer.length, data: file.buffer,
      ...(userId ? { uploadedBy: userId } : {}),
    });
    return this.view(doc.toObject());
  }

  async list(tenantId: Types.ObjectId, ownerType: string, ownerId: Types.ObjectId | string) {
    const rows = await this.files.find({ tenantId, ownerType, ownerId: ownerId as never }).sort({ createdAt: -1 }).lean();
    return rows.map((f) => this.view(f));
  }

  private async own(tenantId: Types.ObjectId, ownerType: string, ownerId: Types.ObjectId | string, id: string, withData = false) {
    const q = isValidObjectId(id)
      ? this.files.findOne({ _id: id, tenantId, ownerType, ownerId: ownerId as never })
      : null;
    const doc = q ? await (withData ? q.select('+data') : q) : null;
    if (!doc) throw new NotFoundException('File not found');
    return doc;
  }

  /** The file as a download (never rendered inline, so an upload cannot run in our origin). */
  async download(tenantId: Types.ObjectId, ownerType: string, ownerId: Types.ObjectId | string, id: string) {
    const f = await this.own(tenantId, ownerType, ownerId, id, true);
    return new StreamableFile(f.data, {
      type: f.mimeType,
      disposition: `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      length: f.size,
    });
  }

  async remove(tenantId: Types.ObjectId, ownerType: string, ownerId: Types.ObjectId | string, id: string) {
    await (await this.own(tenantId, ownerType, ownerId, id)).deleteOne();
    return { ok: true };
  }
}

@Module({
  imports: [MongooseModule.forFeature([{ name: StoredFile.name, schema: StoredFileSchema }])],
  providers: [FilesService],
  exports: [FilesService, MongooseModule],
})
export class FilesModule {}
