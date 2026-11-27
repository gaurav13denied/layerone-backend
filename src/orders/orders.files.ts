import { Controller, Delete, Get, NotFoundException, Param, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Types } from 'mongoose';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { Role, TENANT_ROLES } from '../common/constants.js';
import { FilesService, MAX_FILE_BYTES, type UploadedBytes } from '../files/files.js';
import { type Oid, OrdersCore } from './orders.core.js';
import type { PoFile } from './orders.schemas.js';

/* Spec "Who can do what": Orders & CRM: owner and manager edit, the rest view. */
const ORDER_EDIT = [Role.TenantAdmin, Role.Manager];

const view = (f: PoFile) => ({ name: f.name, mimeType: f.mimeType, size: f.size, uploadedAt: f.uploadedAt });

/**
 * The client's PO document on an order (photo or PDF). The order is looked up
 * in the caller's farm before any file call, so another farm's order, and its
 * file, is a 404. Separate from OrdersController, which other modules construct.
 */
@Roles(...TENANT_ROLES)
@Controller('orders/:id/po-file')
export class OrderFilesController {
  constructor(
    private readonly core: OrdersCore,
    private readonly files: FilesService,
  ) {}

  private async order(me: AuthUser, id: string) {
    await this.core.gate(me, 'orders');
    return this.core.find(this.core.orders, me.tenantId, id, 'Order');
  }

  /** Points the order at a new file (or none) and returns what it pointed at before. */
  private async swap(me: AuthUser, orderId: Oid, poFile: PoFile | null) {
    const before = await this.core.orders
      .findOneAndUpdate(
        { _id: orderId, tenantId: me.tenantId! },
        { $set: { poFile, updatedBy: new Types.ObjectId(me.id) } },
        { returnDocument: 'before' },
      )
      .lean();
    return before?.poFile ?? null;
  }

  /** A file that is already gone is fine: the order no longer points at it either way. */
  private async drop(tenantId: Oid, orderId: Oid, fileId: string) {
    try {
      await this.files.remove(tenantId, 'order', orderId, fileId);
    } catch (e) {
      if (!(e instanceof NotFoundException)) throw e;
    }
  }

  /** Upload, or replace the one already there. Allowed in any status: paperwork can arrive late. */
  @Roles(...ORDER_EDIT)
  @Post()
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FILE_BYTES, files: 1 } }))
  async upload(@CurrentUser() me: AuthUser, @Param('id') id: string, @UploadedFile() file: UploadedBytes | undefined) {
    const order = await this.order(me, id);
    // Saved first: a refused upload leaves the current file in place.
    const saved = await this.files.save(me.tenantId!, 'order', order._id, file, me.id);
    const poFile: PoFile = { id: saved.id, name: saved.name, mimeType: saved.mimeType, size: saved.size, uploadedAt: saved.createdAt };
    // The swap is atomic, so two uploads at once never leave an unreferenced file behind.
    const old = await this.swap(me, order._id, poFile);
    if (old) await this.drop(me.tenantId!, order._id, old.id);
    return { poFile: view(poFile) };
  }

  /** Every role that can view orders may download. */
  @Get()
  async download(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    const order = await this.order(me, id);
    if (!order.poFile) throw new NotFoundException('This order has no PO file');
    return this.files.download(me.tenantId!, 'order', order._id, order.poFile.id);
  }

  @Roles(...ORDER_EDIT)
  @Delete()
  async remove(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    const order = await this.order(me, id);
    const old = await this.swap(me, order._id, null);
    if (!old) throw new NotFoundException('This order has no PO file');
    await this.drop(me.tenantId!, order._id, old.id);
    return { poFile: null };
  }
}
