import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthService } from '../auth/auth.js';
import type { AuthUser } from '../common/auth.guard.js';
import { MODULE_KEYS, Role } from '../common/constants.js';
import { FilamentLine, Supplier, SupplierBill } from '../filament/filament.schemas.js';
import { Printer, PrinterAccount } from '../printers/printers.schemas.js';
import { Tenant, User } from '../schemas/index.js';
import { DemoFarmSeeder } from './seed.demo.js';

export const DEMO_SLUG = 'printhaus-3d';

/**
 * First-run data: the platform super admin and, only when SEED_DEMO=true, the
 * invented example farm from the product spec (Printhaus 3D).
 *
 * The demo farm is made of real records created through the areas' own
 * handlers and services (see seed.demo.ts). It touches no other farm: every
 * step works on the tenant with slug "printhaus-3d" and nothing else.
 */
@Injectable()
export class SeedService implements OnApplicationBootstrap {
  private readonly log = new Logger('Seed');

  constructor(
    private readonly auth: AuthService,
    private readonly moduleRef: ModuleRef,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Tenant.name) private readonly tenants: Model<Tenant>,
    @InjectModel(PrinterAccount.name) private readonly accounts: Model<PrinterAccount>,
    @InjectModel(Printer.name) private readonly printers: Model<Printer>,
    @InjectModel(FilamentLine.name) private readonly filamentLines: Model<FilamentLine>,
    @InjectModel(Supplier.name) private readonly suppliers: Model<Supplier>,
    @InjectModel(SupplierBill.name) private readonly supplierBills: Model<SupplierBill>,
  ) {}

  async onApplicationBootstrap() {
    await this.seedSuperAdmin();
    if (process.env.SEED_DEMO === 'true') {
      try {
        await this.seedDemo();
      } catch (e) {
        // the demo farm must never stop the API from starting
        this.log.error(`Demo farm seed failed: ${(e as Error).message}`);
      }
    }
  }

  private async seedSuperAdmin() {
    if (await this.users.exists({ role: Role.SuperAdmin })) return;
    const { SUPER_ADMIN_EMAIL: email, SUPER_ADMIN_PASSWORD: password } = process.env;
    if (!email || !password) {
      this.log.warn('No super admin yet: set SUPER_ADMIN_EMAIL and SUPER_ADMIN_PASSWORD in .env');
      return;
    }
    await this.users.create({
      tenantId: null,
      name: process.env.SUPER_ADMIN_NAME || 'Super Admin',
      email,
      passwordHash: await this.auth.hash(password),
      role: Role.SuperAdmin,
    });
    this.log.log(`Super admin created: ${email}`);
  }

  /**
   * Creates the demo farm if it is missing, then tops up whatever it lacks.
   * Safe to run any number of times. Returns what was added and any section
   * that could not be completed; null when there is no demo farm to work on.
   */
  async seedDemo() {
    const tenant = await this.seedDemoTenant();
    if (!tenant) return null;
    await this.seedDemoPrinters(tenant._id);
    const admin = await this.users.findOne({ tenantId: tenant._id, role: Role.TenantAdmin, active: true }).sort({ createdAt: 1 }).lean();
    if (!admin) {
      this.log.warn('Demo farm has no active admin: its records were not seeded');
      return null;
    }
    const me: AuthUser = { id: String(admin._id), tenantId: tenant._id, role: admin.role, name: admin.name, email: admin.email };
    return new DemoFarmSeeder(this.moduleRef, me, {
      filamentLines: this.filamentLines,
      suppliers: this.suppliers,
      supplierBills: this.supplierBills,
    }).run();
  }

  /** The demo farm, its admin and its four team members. An existing farm is returned as it is. */
  private async seedDemoTenant() {
    const existing = await this.tenants.findOne({ slug: DEMO_SLUG }).lean();
    if (existing) return existing;
    const { DEMO_ADMIN_EMAIL: email, DEMO_ADMIN_PASSWORD: password } = process.env;
    if (!email || !password) return null;

    const { tenant } = await this.auth.createTenantWithAdmin({
      farmName: 'Printhaus 3D',
      name: 'Anil Deshpande',
      email,
      password,
      modules: MODULE_KEYS,
    });
    const tenantId = tenant._id;
    const domain = email.split('@')[1];

    const team = await Promise.all(
      ([
        ['Meera Kulkarni', 'meera', Role.Manager],
        ['Ravi Shinde', 'ravi', Role.Operator],
        ['Sunita Pawar', 'sunita', Role.Packer],
        ['Farhan Qureshi', 'farhan', Role.Accountant],
      ] as const).map(async ([name, local, role]) => ({
        tenantId,
        name,
        email: `${local}@${domain}`,
        role,
        passwordHash: await this.auth.hash(password),
      })),
    );
    // an email already used by another account is left alone
    const taken = new Set((await this.users.find({ email: { $in: team.map((u) => u.email) } }).select('email').lean()).map((u) => u.email));
    await this.users.insertMany(team.filter((u) => !taken.has(u.email)));
    this.log.log(`Demo farm "Printhaus 3D" created with admin ${email}`);
    return tenant.toObject();
  }

  /** The example farm mixes brands: two Bambu accounts, a Klipper printer and a manual one. */
  private async seedDemoPrinters(tenantId: Types.ObjectId) {
    if (await this.accounts.exists({ tenantId })) return;
    const now = new Date();
    const [pune, nagpur, klipper, manual] = await this.accounts.insertMany([
      { tenantId, label: 'Bambu account · Pune', connection: 'bambu_cloud', identifier: 'pune@printhaus.test', location: 'Pune', status: 'connected', lastSyncAt: now },
      { tenantId, label: 'Bambu account · Nagpur', connection: 'bambu_cloud', identifier: 'nagpur@printhaus.test', location: 'Nagpur', status: 'connected', lastSyncAt: now },
      { tenantId, label: 'Voron (Klipper)', connection: 'moonraker', identifier: 'http://192.168.1.40:7125', location: 'Nagpur', status: 'connected', lastSyncAt: now },
      { tenantId, label: 'Other printers', connection: 'manual', identifier: 'Snapmaker', location: 'Pune' },
    ]);
    const p = (account: { _id: unknown; location: string }, name: string, brand: string, model: string, hasAMS: boolean, state: string, percent: number, jobName: string, minutesLeft: number) => ({
      tenantId, accountId: account._id, name, brand, model, serial: name, hasAMS, location: account.location,
      status: { state, percent, jobName, minutesLeft, updatedAt: now },
    });
    await this.printers.insertMany([
      p(pune, 'P1S-1', 'Bambu Lab', 'P1S', true, 'printing', 74, 'Desk Dragon White ×8', 52),
      p(pune, 'P1S-2', 'Bambu Lab', 'P1S', true, 'failed', 62, 'Desk Dragon Black ×8', 0),
      p(pune, 'A1-1', 'Bambu Lab', 'A1', false, 'harvest', 100, 'Cable Clip ×24', 0),
      p(nagpur, 'A1-2', 'Bambu Lab', 'A1', false, 'printing', 31, 'Ring Stand ×12', 164),
      p(nagpur, 'A1-3', 'Bambu Lab', 'A1', true, 'printing', 88, 'Phone Holder ×6', 19),
      p(nagpur, 'P1S-3', 'Bambu Lab', 'P1S', true, 'idle', 0, '', 0),
      p(nagpur, 'X1C-1', 'Bambu Lab', 'X1C', true, 'printing', 47, 'Desk Dragon Black ×8', 121),
      p(klipper, 'Voron-1', 'Klipper', 'Voron 2.4', false, 'printing', 12, 'Pen Cup ×4', 236),
      p(manual, 'Snap-1', 'Snapmaker', 'U1', false, 'printing', 0, 'Pen Cup ×2', 0),
    ]);
    this.log.log('Demo printers created');
  }
}
