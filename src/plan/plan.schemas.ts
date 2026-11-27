import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { HydratedDocument, Schema as MSchema, Types } from 'mongoose';

const Id = MSchema.Types.ObjectId;

/** Spec: "Failures": optional reason for a print that stopped early. */
export const FAILURE_REASONS = ['Bed adhesion', 'Spaghetti', 'Nozzle clog', 'Filament ran out', 'Other'] as const;

/* ---------- Item print profile: how an item prints (one per item and variant) ---------- */
@Schema({ _id: false })
export class FilamentRef {
  @Prop({ type: String, trim: true, default: '' }) material: string;
  @Prop({ type: String, trim: true, default: '' }) brand: string;
  @Prop({ type: String, trim: true, default: '' }) colour: string;
}
const FilamentRefSchema = SchemaFactory.createForClass(FilamentRef);

/** One extra colour of an AMS item: grams of that filament in each piece. */
@Schema({ _id: false })
export class ColourGrams {
  @Prop({ type: String, trim: true, default: '' }) material: string;
  @Prop({ type: String, trim: true, default: '' }) brand: string;
  @Prop({ type: String, trim: true, required: true }) colour: string;
  @Prop({ type: Number, required: true, min: 0 }) grams: number;
}

@Schema({ timestamps: true })
export class ItemProfile {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Item', required: true, index: true }) itemId: Types.ObjectId;
  /** One of the item's variants; '' is the profile for every variant without its own. */
  @Prop({ type: String, trim: true, default: '' }) variant: string;
  @Prop({ type: Number, required: true, min: 1 }) piecesPerPlate: number;
  /** Learned: the person's first value, then a running average with real jobs. */
  @Prop({ type: Number, required: true, min: 1 }) minutesPerPlate: number;
  /** What the person typed (the slicer estimate); the starting point of the average. */
  @Prop({ type: Number, required: true, min: 1 }) minutesPerPlateStart: number;
  /** How many real finished jobs are in the average. */
  @Prop({ type: Number, default: 0 }) minutesSamples: number;
  /** All filament in one piece, every colour together. */
  @Prop({ type: Number, default: 0, min: 0 }) gramsPerPiece: number;
  /** The main filament line, e.g. PLA · PolyMax · Black. */
  @Prop({ type: FilamentRefSchema, default: () => ({}) }) filamentLine: FilamentRef;
  /** AMS items: grams per piece of each extra colour (the rest is the main line). */
  @Prop({ type: [SchemaFactory.createForClass(ColourGrams)], default: [] }) multiColour: ColourGrams[];
  @Prop({ type: Boolean, default: false }) needsAMS: boolean;
  /** Printer models that may print it; empty = any model. */
  @Prop({ type: [String], default: [] }) allowedModels: string[];
  createdAt: Date;
  updatedAt: Date;
}
export type ItemProfileDocument = HydratedDocument<ItemProfile>;
export const ItemProfileSchema = SchemaFactory.createForClass(ItemProfile);
ItemProfileSchema.index({ tenantId: 1, itemId: 1, variant: 1 }, { unique: true });

/* ---------- Job-name link: file name -> item, learned once ---------- */
@Schema({ timestamps: true })
export class JobNameLink {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  /** Lower-cased, trimmed file name. */
  @Prop({ type: String, required: true }) jobName: string;
  @Prop({ type: Id, ref: 'Item', required: true }) itemId: Types.ObjectId;
  @Prop({ type: String, trim: true, default: '' }) variant: string;
  @Prop({ type: Number, required: true, min: 1 }) piecesPerPlate: number;
  @Prop({ type: Id, ref: 'User', default: null }) createdBy: Types.ObjectId | null;
  createdAt: Date;
}
export const JobNameLinkSchema = SchemaFactory.createForClass(JobNameLink);
JobNameLinkSchema.index({ tenantId: 1, jobName: 1 }, { unique: true });

/* ---------- Print job: one row per print, built by watching printer status ---------- */
export const JOB_RESULTS = ['printing', 'done', 'failed', 'unknown'] as const;
export type JobResult = (typeof JOB_RESULTS)[number];

@Schema({ timestamps: true })
export class PrintJob {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Printer', required: true, index: true }) printerId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Location', default: null }) locationId: Types.ObjectId | null;
  @Prop({ type: String, default: '' }) jobName: string;
  @Prop({ type: Id, ref: 'Item', default: null }) itemId: Types.ObjectId | null;
  @Prop({ type: String, default: '' }) variant: string;
  @Prop({ type: Id, ref: 'PlanRow', default: null }) planRowId: Types.ObjectId | null;
  @Prop({ type: Date, required: true, index: true }) startedAt: Date;
  @Prop({ type: Date, default: null }) endedAt: Date | null;
  @Prop({ type: Number, default: 0 }) minutes: number;
  /** printing = still running; unknown = it ended while nobody could see how. */
  @Prop({ type: String, enum: JOB_RESULTS, default: 'printing', index: true }) result: JobResult;
  @Prop({ type: Number, default: null }) stoppedAtPct: number | null;
  @Prop({ type: String, default: '' }) failureReason: string;
  /** Pieces per plate when the job was linked to an item. */
  @Prop({ type: Number, default: 0 }) countedPieces: number;
  @Prop({ type: Number, default: null }) good: number | null;
  @Prop({ type: Number, default: null }) bad: number | null;
  @Prop({ type: String, default: '' }) badReason: string;
  /** Empty = not confirmed. */
  @Prop({ type: Id, ref: 'User', default: null }) harvestedBy: Types.ObjectId | null;
  @Prop({ type: Date, default: null }) harvestedAt: Date | null;
  /** Good pieces that went into order harvest records (the rest went to the shelf or to no order). */
  @Prop({ type: Number, default: 0 }) orderGood: number;
  /** Grams logged to Filament for this job (used + waste). */
  @Prop({ type: Number, default: 0 }) gramsUsed: number;
  /** '' = nothing to log yet; logged; no_line = the profile's filament line matches no line in Filament. */
  @Prop({ type: String, enum: ['', 'logged', 'no_line'], default: '' }) filament: string;
  /** True once this job's minutes are in the item profile's average. */
  @Prop({ type: Boolean, default: false }) learned: boolean;
  createdAt: Date;
}
export type PrintJobDocument = HydratedDocument<PrintJob>;
export const PrintJobSchema = SchemaFactory.createForClass(PrintJob);
PrintJobSchema.index({ tenantId: 1, printerId: 1, startedAt: -1 });

/* ---------- Last seen status per printer: lets the watcher survive restarts ---------- */
@Schema({ timestamps: true })
export class PrinterSeen {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Printer', required: true, unique: true }) printerId: Types.ObjectId;
  @Prop({ type: String, default: 'idle' }) state: string;
  @Prop({ type: Number, default: 0 }) percent: number;
  @Prop({ type: String, default: '' }) jobName: string;
  /** A job is open (started, no end seen yet). */
  @Prop({ type: Boolean, default: false }) jobOpen: boolean;
  @Prop({ type: Date, default: null }) startedAt: Date | null;
  /** Set while an open job's printer shows idle or offline. */
  @Prop({ type: Date, default: null }) awaySince: Date | null;
}
export const PrinterSeenSchema = SchemaFactory.createForClass(PrinterSeen);

/* ---------- Idle time: what the watcher saw, kept for a limited time (see plan.idle.ts) ---------- */

/** Idle records are removed after this, to keep the database small. */
export const IDLE_RETENTION_DAYS = 400;

/** The last saved look at a printer: where the next observed stretch starts. Lets a restart be seen as a gap. */
@Schema({ versionKey: false })
export class PrinterWatch {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Printer', required: true, unique: true }) printerId: Types.ObjectId;
  @Prop({ type: Date, required: true }) observedAt: Date;
  @Prop({ type: String, required: true }) mode: string;
}
export const PrinterWatchSchema = SchemaFactory.createForClass(PrinterWatch);

/** One unbroken, observed idle stretch inside working hours. */
@Schema({ versionKey: false })
export class IdlePeriod {
  @Prop({ type: Id, ref: 'Tenant', required: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Printer', required: true }) printerId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Location', default: null }) locationId: Types.ObjectId | null;
  /** harvest_wait | idle_planned | idle_unplanned */
  @Prop({ type: String, enum: ['harvest_wait', 'idle_planned', 'idle_unplanned'], required: true }) kind: string;
  @Prop({ type: Date, required: true }) from: Date;
  @Prop({ type: Date, required: true }) to: Date;
  @Prop({ type: Number, required: true }) seconds: number;
}
export const IdlePeriodSchema = SchemaFactory.createForClass(IdlePeriod);
IdlePeriodSchema.index({ tenantId: 1, printerId: 1, to: -1 });
IdlePeriodSchema.index({ to: 1 }, { expireAfterSeconds: IDLE_RETENTION_DAYS * 86_400 });

/** One printer's observed working time on one farm day: what reports add up. */
@Schema({ versionKey: false })
export class IdleDay {
  @Prop({ type: Id, ref: 'Tenant', required: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Printer', required: true }) printerId: Types.ObjectId;
  /** "YYYY-MM-DD" in the farm's time zone. */
  @Prop({ type: String, required: true }) day: string;
  /** The same day at UTC midnight, for expiry. */
  @Prop({ type: Date, required: true }) date: Date;
  @Prop({ type: Number, default: 0 }) busySec: number;
  @Prop({ type: Number, default: 0 }) harvestWaitSec: number;
  @Prop({ type: Number, default: 0 }) idlePlannedSec: number;
  @Prop({ type: Number, default: 0 }) idleUnplannedSec: number;
  @Prop({ type: Number, default: 0 }) failedSec: number;
  @Prop({ type: Number, default: 0 }) offlineSec: number;
}
export const IdleDaySchema = SchemaFactory.createForClass(IdleDay);
IdleDaySchema.index({ tenantId: 1, day: 1, printerId: 1 });
IdleDaySchema.index({ printerId: 1, day: 1 }, { unique: true });
IdleDaySchema.index({ date: 1 }, { expireAfterSeconds: IDLE_RETENTION_DAYS * 86_400 });

/* ---------- Plan week: one published plan per farm per week, plus drafts ---------- */
@Schema({ timestamps: true })
export class PlanWeek {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  /** Monday, UTC midnight. */
  @Prop({ type: Date, required: true, index: true }) weekStart: Date;
  /** superseded = a published plan that a re-plan replaced; kept for history. */
  @Prop({ type: String, enum: ['draft', 'published', 'superseded'], default: 'draft', index: true }) status: string;
  @Prop({ type: Date, required: true }) generatedAt: Date;
  @Prop({ type: Id, ref: 'User', default: null }) generatedBy: Types.ObjectId | null;
  @Prop({ type: Date, default: null }) publishedAt: Date | null;
  @Prop({ type: Id, ref: 'User', default: null }) publishedBy: Types.ObjectId | null;
  @Prop({ type: Number, default: 0 }) capacityUsedPct: number;
  /** item, qty, reason, suggested fix */
  @Prop({ type: [MSchema.Types.Mixed], default: [] }) notFit: Record<string, unknown>[];
  /** Orders the plan cannot finish in time, with the reason. */
  @Prop({ type: [MSchema.Types.Mixed], default: [] }) atRisk: Record<string, unknown>[];
  /** Hours each printer had when the plan was made: printerId -> hours. */
  @Prop({ type: MSchema.Types.Mixed, default: {} }) capacity: Record<string, number>;
  createdAt: Date;
}
export type PlanWeekDocument = HydratedDocument<PlanWeek>;
export const PlanWeekSchema = SchemaFactory.createForClass(PlanWeek);

@Schema({ _id: false })
export class Allocation {
  @Prop({ type: String, enum: ['order', 'shelf'], required: true }) kind: string;
  @Prop({ type: Id, default: null }) orderLineId: Types.ObjectId | null;
  @Prop({ type: Id, default: null }) orderId: Types.ObjectId | null;
  /** Shelf restock request id (owned by Online orders). */
  @Prop({ type: String, default: '' }) restockId: string;
  @Prop({ type: Number, required: true }) qty: number;
  /** Pieces of this allocation already confirmed at harvest. */
  @Prop({ type: Number, default: 0 }) printed: number;
  @Prop({ type: Date, default: null }) dueDate: Date | null;
  /** The plan starts it after its latest start. */
  @Prop({ type: Boolean, default: false }) late: boolean;
}

export const ROW_STATUSES = ['planned', 'part_done', 'done', 'carried', 'failed'] as const;

/* ---------- Plan row: one per printer and item in the week ---------- */
@Schema({ timestamps: true })
export class PlanRow {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  @Prop({ type: Id, ref: 'PlanWeek', required: true, index: true }) weekId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Printer', required: true, index: true }) printerId: Types.ObjectId;
  @Prop({ type: Id, ref: 'Location', default: null }) locationId: Types.ObjectId | null;
  @Prop({ type: Id, ref: 'Item', required: true }) itemId: Types.ObjectId;
  @Prop({ type: String, default: '' }) variant: string;
  @Prop({ type: Number, required: true, min: 1 }) plates: number;
  @Prop({ type: Number, required: true }) pieces: number;
  @Prop({ type: Number, required: true }) estHours: number;
  @Prop({ type: [SchemaFactory.createForClass(Allocation)], default: [] }) allocations: Allocation[];
  @Prop({ type: String, enum: ROW_STATUSES, default: 'planned' }) status: string;
  @Prop({ type: Boolean, default: false }) locked: boolean;
  /** Weeks this work has been carried over; flagged at 2. */
  @Prop({ type: Number, default: 0 }) carriedCount: number;
  /** A run of 8 hours or more: "start before you leave". */
  @Prop({ type: Boolean, default: false }) eveningStart: boolean;
  /** Good pieces from confirmed harvests. Written by the app only. */
  @Prop({ type: Number, default: 0 }) printedPieces: number;
  /** Position on the printer's list. */
  @Prop({ type: Number, default: 0 }) seq: number;
  /** From the item profile when the row was made. */
  @Prop({ type: Number, default: 1 }) piecesPerPlate: number;
  @Prop({ type: Number, default: 0 }) minutesPerPlate: number;
  @Prop({ type: Number, default: 0 }) gramsPerPiece: number;
  @Prop({ type: FilamentRefSchema, default: () => ({}) }) filamentLine: FilamentRef;
  @Prop({ type: [MSchema.Types.Mixed], default: [] }) multiColour: { material: string; brand: string; colour: string; grams: number }[];
  /** Planned pieces per day, Monday first. */
  @Prop({ type: [Number], default: [] }) days: number[];
  /** "How the plan chose printers". */
  @Prop({ type: [String], default: [] }) why: string[];
  createdAt: Date;
}
export type PlanRowDocument = HydratedDocument<PlanRow>;
export const PlanRowSchema = SchemaFactory.createForClass(PlanRow);

/* ---------- Weekly review: the Monday "review done" marker ---------- */
@Schema({ timestamps: true })
export class WeeklyReview {
  @Prop({ type: Id, ref: 'Tenant', required: true, index: true }) tenantId: Types.ObjectId;
  /** Monday of the week the review was done in. */
  @Prop({ type: Date, required: true }) weekStart: Date;
  @Prop({ type: Date, required: true }) doneAt: Date;
  @Prop({ type: Id, ref: 'User', default: null }) doneBy: Types.ObjectId | null;
  /** Harvests still unconfirmed when Done was tapped. */
  @Prop({ type: Number, default: 0 }) leftUnconfirmed: number;
}
export const WeeklyReviewSchema = SchemaFactory.createForClass(WeeklyReview);
WeeklyReviewSchema.index({ tenantId: 1, weekStart: 1 }, { unique: true });
