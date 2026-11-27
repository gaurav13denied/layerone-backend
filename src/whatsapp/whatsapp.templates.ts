/*
 * The four utility templates of the spec (order confirmed, shipped, bill,
 * payment reminder). Positional variables, with example values, as Meta's
 * template components page describes. Meta refuses a variable at the very
 * start or end of the body (error 2388299), so every body ends in words.
 * Meta reviews each one and may change its category or reject it.
 */

export const TEMPLATE_LANGUAGE = 'en';

export interface TemplateDef {
  kind: 'order_confirmed' | 'order_shipped' | 'bill_ready' | 'payment_reminder';
  /** The name on Meta's side. */
  name: string;
  title: string;
  body: string;
  /** What each {{n}} is, in order. */
  params: string[];
  example: string[];
}

export const TEMPLATES: TemplateDef[] = [
  {
    kind: 'order_confirmed',
    name: 'layerone_order_confirmed',
    title: 'Order confirmed',
    body: 'Hi {{1}}, your order {{2}} is confirmed. Items: {{3}}. The due date is {{4}}. Regards from {{5}}, reply here if anything needs to change.',
    params: ['contact name', 'order reference', 'items', 'due date', 'farm name'],
    example: ['Priya', 'PO-2311', 'Desk Dragon (Black) 40, Ring Stand 30', '5 Nov', 'Layer Works'],
  },
  {
    kind: 'order_shipped',
    name: 'layerone_order_shipped',
    title: 'Order shipped',
    body: 'Hi {{1}}, your order {{2}} has been shipped. In this parcel: {{3}}. Tracking details: {{4}}. Regards from {{5}}, reply here with any question.',
    params: ['contact name', 'order reference', 'items', 'tracking details', 'farm name'],
    example: ['Priya', 'PO-2311', 'Ring Stand 30', 'Delhivery 1234567890', 'Layer Works'],
  },
  {
    kind: 'bill_ready',
    name: 'layerone_bill_ready',
    title: 'Bill',
    body: 'Hi {{1}}, your bill {{2}} for an amount of Rs {{3}} is ready. Payment is due on {{4}}. Regards from {{5}}, reply here with any question.',
    params: ['contact name', 'bill number', 'amount', 'due date', 'farm name'],
    example: ['Priya', 'INV-104', '12,500', '20 Nov', 'Layer Works'],
  },
  {
    kind: 'payment_reminder',
    name: 'layerone_payment_reminder',
    title: 'Payment reminder',
    body: 'Hi {{1}}, this is a reminder that bill {{2}} for an amount of Rs {{3}} was due on {{4}}. Please ignore this if it is already paid. Regards from {{5}}, reply here with any question.',
    params: ['contact name', 'bill number', 'amount', 'due date', 'farm name'],
    example: ['Priya', 'INV-104', '12,500', '20 Nov', 'Layer Works'],
  },
];

export type TemplateKind = TemplateDef['kind'];
export const templateDef = (kind: string) => TEMPLATES.find((t) => t.kind === kind || t.name === kind);

/** The request body for POST /<WABA_ID>/message_templates. */
export function templateRequest(def: TemplateDef) {
  return {
    name: def.name,
    language: TEMPLATE_LANGUAGE,
    category: 'UTILITY',
    components: [{ type: 'BODY', text: def.body, example: { body_text: [def.example] } }],
  };
}

/**
 * A value as a template accepts it: one line, no tabs or runs of spaces, not
 * empty, and short enough that the whole body stays under 1,024 characters.
 */
export function templateValue(value: string, max = 160) {
  const one = value.replace(/\s+/g, ' ').trim();
  if (!one) return '-';
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

/** The send request's "template" object. */
export function templateMessage(def: TemplateDef, values: string[]) {
  return {
    name: def.name,
    language: { code: TEMPLATE_LANGUAGE },
    components: [
      {
        type: 'body',
        parameters: def.params.map((_, i) => ({ type: 'text', text: templateValue(values[i] ?? '', i === 2 ? 600 : 160) })),
      },
    ],
  };
}
