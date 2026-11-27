import type { Types } from 'mongoose';
import { planFilamentNeedByLine } from '../plan/plan.hooks.js';

/**
 * Kg each filament line needs for the coming week's plan: filament line id -> kg.
 * Supplied by the Weekly plan (plan rows × item grams per piece, per location
 * and filament line). Empty for a farm with no plan, so the buy rule then
 * runs on average use + safety only.
 */
export async function getPlanNeed(tenantId: Types.ObjectId | string): Promise<Map<string, number>> {
  return planFilamentNeedByLine(tenantId);
}
