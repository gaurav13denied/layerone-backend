export enum Role {
  SuperAdmin = 'super_admin',
  TenantAdmin = 'tenant_admin',
  Manager = 'manager',
  Operator = 'operator',
  Packer = 'packer',
  Accountant = 'accountant',
}

/** Roles a tenant admin can give to people inside their own farm. */
export const TENANT_ROLES: Role[] = [
  Role.TenantAdmin,
  Role.Manager,
  Role.Operator,
  Role.Packer,
  Role.Accountant,
];

export interface ModuleDef {
  key: string;
  name: string;
  description: string;
  /** Core modules are on for every tenant and cannot be switched off. */
  core?: boolean;
}

/**
 * Every area of the app that can be switched on or off per tenant by the
 * super admin. CRM is core: every tenant always has it.
 */
export const MODULES: ModuleDef[] = [
  { key: 'crm', name: 'Clients & CRM', description: 'Clients, contacts, follow-ups and activity', core: true },
  { key: 'orders', name: 'Orders', description: 'Orders, parcels and progress markers' },
  { key: 'whatsapp', name: 'WhatsApp drafts', description: 'Tagged WhatsApp messages become draft orders' },
  { key: 'online_orders', name: 'Online orders', description: 'Amazon, Flipkart and website orders, shelf stock' },
  { key: 'plan', name: 'Weekly plan', description: "Each printer's work for the week" },
  { key: 'printing', name: 'Printing', description: 'Live printers, harvest and job log' },
  { key: 'calendar', name: 'Printer calendar', description: 'Plate finishes as calendar events' },
  { key: 'filament', name: 'Filament', description: 'Stock in kg, supplier bills and buy list' },
  { key: 'delivery', name: 'Stock & delivery', description: 'Printed stock and courier tracking' },
  { key: 'billing', name: 'Billing', description: 'Price list, bills, payments and statements' },
  { key: 'reports', name: 'Reports', description: 'Internal performance and client documents' },
];

export const MODULE_KEYS = MODULES.map((m) => m.key);
export const CORE_MODULE_KEYS = MODULES.filter((m) => m.core).map((m) => m.key);

/** Keeps only known module keys and always includes the core ones. */
export function normalizeModules(keys: string[] | undefined): string[] {
  const wanted = new Set([...(keys ?? []), ...CORE_MODULE_KEYS]);
  return MODULE_KEYS.filter((k) => wanted.has(k));
}

/** Notification area -> the module that owns it. */
export const AREA_MODULE: Record<string, string> = {
  orders: 'orders',
  crm: 'crm',
  shop: 'online_orders',
  plan: 'plan',
  printing: 'printing',
  filament: 'filament',
  delivery: 'delivery',
  billing: 'billing',
  reports: 'reports',
  whatsapp: 'whatsapp',
};

export const AREA_LABEL: Record<string, string> = {
  orders: 'Orders',
  crm: 'CRM',
  shop: 'Online orders',
  plan: 'Weekly plan',
  printing: 'Printing',
  filament: 'Filament',
  delivery: 'Delivery',
  billing: 'Billing',
  reports: 'Reports',
  whatsapp: 'WhatsApp',
};
