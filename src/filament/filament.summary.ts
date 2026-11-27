import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { SupplierBill } from './filament.schemas.js';
import { FilamentService } from './filament.service.js';

export interface FilamentSummary {
  /** Active lines below their buy point. */
  linesToBuy: number;
  /** Fewest days of stock left on any active line that is being used; null when nothing is being used. */
  lowestDaysLeft: number | null;
  /** Active lines with no count in BusinessSettings.filamentCountDays days. */
  countOverdueLines: number;
  /** Supplier bills entered but not confirmed. */
  unconfirmedBills: number;
}

/**
 * Filament figures for the Home dashboard and the notification rules.
 * FilamentModule exports this provider, so any module that imports
 * FilamentModule (AppModule already does) can inject it and call
 * `filamentSummary(tenantId)`.
 */
@Injectable()
export class FilamentSummaryService {
  constructor(
    private readonly filament: FilamentService,
    @InjectModel(SupplierBill.name) private readonly bills: Model<SupplierBill>,
  ) {}

  async filamentSummary(tenantId: Types.ObjectId | string, now = new Date()): Promise<FilamentSummary> {
    const t = this.filament.oid(tenantId);
    const [rows, unconfirmedBills] = await Promise.all([
      this.filament.board(t, now),
      this.bills.countDocuments({ tenantId: t, status: 'uploaded' }),
    ]);
    const active = rows.filter((r) => r.active);
    const days = active.map((r) => r.daysLeft).filter((d): d is number => d !== null);
    return {
      linesToBuy: active.filter((r) => r.buy).length,
      lowestDaysLeft: days.length ? Math.min(...days) : null,
      countOverdueLines: active.filter((r) => r.countOverdue).length,
      unconfirmedBills,
    };
  }
}
