import { NotImplementedException } from '@nestjs/common';

export interface ReadBillResult {
  supplierName: string;
  invoiceNo: string;
  date: string;
  lines: { description: string; kg: number; pricePerKg: number }[];
  gst: number;
  total: number;
}

/**
 * UNIMPLEMENTED BOUNDARY: "read lines from an uploaded supplier bill PDF".
 *
 * The spec has the app read the supplier, invoice number, date and lines from
 * the PDF so the person only confirms them. That needs file storage and a
 * document-reading model, neither of which exists in this build. Nothing
 * calls this yet; supplier bills are typed by hand (POST /filament/bills).
 * When it is built, its result pre-fills the same bill form and the bill
 * still starts as "uploaded" until a person confirms it.
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export async function readBillLinesFromPdf(pdf: Buffer): Promise<ReadBillResult> {
  throw new NotImplementedException('Reading supplier bill PDFs is not built yet; enter the bill by hand');
}
