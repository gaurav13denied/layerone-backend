import { Injectable } from '@nestjs/common';
import { Types } from 'mongoose';
import { BillingService } from './billing.service.js';

export interface BillingSummary {
  /** Rupees still to come in on ready and sent bills. */
  owed: number;
  /** The part of `owed` that is past its due date. */
  overdue: number;
  /** Total of ready and sent bills dated this calendar month. */
  billedThisMonth: number;
  /** Money received this calendar month (TDS not counted). */
  receivedThisMonth: number;
  /** Bills made and complete, waiting for a person to send them. */
  billsReadyToSend: number;
  /** Draft bills held back because an item has no price. */
  priceMissingBills: number;
}

/**
 * Billing figures for the Home dashboard and the notification rules.
 * BillingModule exports this provider: import BillingModule, inject
 * `BillingSummaryService` and call `forTenant(tenantId)`.
 *
 * It first makes the bill for any delivered parcel that has none, so the
 * figures are complete. A farm without the Billing module gets zeros and
 * nothing is written.
 */
@Injectable()
export class BillingSummaryService {
  constructor(private readonly billing: BillingService) {}

  async forTenant(tenantId: Types.ObjectId | string): Promise<BillingSummary> {
    const s = await this.billing.summary(tenantId);
    return {
      owed: s.owed,
      overdue: s.overdue,
      billedThisMonth: s.billedThisMonth,
      receivedThisMonth: s.receivedThisMonth,
      billsReadyToSend: s.billsReadyToSend,
      priceMissingBills: s.priceMissingBills,
    };
  }
}
