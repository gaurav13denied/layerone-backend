import type { Client } from '../crm/crm.schemas.js';
import type { Lean, Oid, OrdersCore } from '../orders/orders.core.js';

export const digits = (s: string | undefined | null) => (s ?? '').replace(/\D/g, '');

/** Digits with the country code: a bare 10-digit Indian mobile number gets 91. */
export function waNumber(phone: string) {
  const d = digits(phone);
  return d.length === 10 ? `91${d}` : d;
}

/** A contact of the client who has agreed to WhatsApp messages; spec "Opt-in: record each contact's opt-in before sending". */
export async function optInContact(core: OrdersCore, tenantId: Oid, client: Lean<Client>) {
  const contacts = await core.contacts.find({ tenantId, clientId: client._id }).sort({ createdAt: 1 }).lean();
  const withPhone = contacts.filter((c) => digits(c.phone).length >= 10);
  const ok = withPhone.filter((c) => c.whatsappOptIn);
  const pick = ok.find((c) => c.receivesUpdates) ?? ok[0];
  if (!pick) {
    const reason = !contacts.length
      ? `${client.name} has no contact yet. Add one in Clients & CRM, or copy the text.`
      : !withPhone.length
        ? `No contact of ${client.name} has a phone number. Add one in Clients & CRM, or copy the text.`
        : `No contact of ${client.name} has a WhatsApp opt-in recorded, so there is no send link. Record the opt-in in Clients & CRM, or copy the text.`;
    return { id: null, name: '', firstName: '', phone: '', reason };
  }
  return { id: pick._id, name: pick.name, firstName: pick.name.split(/\s+/)[0], phone: waNumber(pick.phone), reason: '' };
}

/** The farm's contacts whose number ends in the same ten digits; one client only, otherwise nobody is guessed. */
export async function contactByPhone(core: OrdersCore, tenantId: Oid, phone: string) {
  if (digits(phone).length < 10) return null;
  const last10 = digits(phone).slice(-10);
  const contacts = await core.contacts.find({ tenantId, phone: { $ne: '' } }).select('phone clientId whatsappOptIn').lean();
  const hits = contacts.filter((c) => digits(c.phone).slice(-10) === last10);
  if (new Set(hits.map((c) => String(c.clientId))).size !== 1) return null;
  return hits.find((c) => c.whatsappOptIn) ?? hits[0];
}
