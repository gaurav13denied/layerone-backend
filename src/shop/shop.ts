import {
  Body,
  CanActivate,
  Controller,
  ExecutionContext,
  ForbiddenException,
  Get,
  Injectable,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsMongoId,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { type AuthUser, CurrentUser, Roles } from '../common/auth.guard.js';
import { Role, TENANT_ROLES } from '../common/constants.js';
import { CHANNEL_KINDS, CHANNEL_LABEL } from './shop.schemas.js';
import { ShopService } from './shop.service.js';
import { shopSummary } from './shop.summary.js';

/** Spec "Who can do what": owner, manager and packer edit Online orders; operator and accountant view. */
const EDIT = [Role.TenantAdmin, Role.Manager, Role.Packer];

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** Rejects every Online orders route when the module is switched off for the farm. */
@Injectable()
export class ShopGate implements CanActivate {
  constructor(private readonly shop: ShopService) {}
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const me: AuthUser | undefined = ctx.switchToHttp().getRequest().user;
    if (!me || !(await this.shop.moduleOn(me.tenantId))) {
      throw new ForbiddenException('Online orders is not switched on for this farm');
    }
    return true;
  }
}

class ChannelDto {
  @IsIn(CHANNEL_KINDS) kind: string;
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(80) accountName: string;
}
class UpdateChannelDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(2) @MaxLength(80) accountName?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}

class ListingDto {
  @IsMongoId() channelId: string;
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) sku: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(200) title?: string;
  /** Checked in the service so a missing item gets a clear message. */
  @IsOptional() @IsMongoId() itemId?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(40) variant?: string;
  @IsOptional() @IsInt() @Min(1) @Max(1000) piecesPerUnit?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(10_000_000) price?: number;
}
class UpdateListingDto {
  @IsOptional() @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) sku?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(200) title?: string;
  @IsOptional() @IsMongoId() itemId?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(40) variant?: string;
  @IsOptional() @IsInt() @Min(1) @Max(1000) piecesPerUnit?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(10_000_000) price?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}

class OrderLineDto {
  @IsMongoId() listingId: string;
  @IsInt() @Min(1) @Max(10_000) qty: number;
  /** Rupees per unit; the listing's price when left out. */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(10_000_000) price?: number;
}
class OrderDto {
  @IsMongoId() channelId: string;
  @Transform(trim) @IsString() @MinLength(1) @MaxLength(80) externalId: string;
  @IsOptional() @IsDateString() orderedAt?: string;
  @IsDateString() dispatchBy: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(80) buyerCity?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => OrderLineDto)
  lines: OrderLineDto[];
}
class UpdateOrderDto {
  @IsOptional() @IsDateString() dispatchBy?: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(80) buyerCity?: string;
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => OrderLineDto)
  lines?: OrderLineDto[];
}
class PackDto {
  @IsOptional() @IsMongoId() locationId?: string;
}
class CancelDto {
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(300) reason: string;
}
class ReturnCheckDto {
  @IsIn(['restock', 'discard']) result: 'restock' | 'discard';
  @IsOptional() @IsMongoId() locationId?: string;
}

class ShelfKeyDto {
  @IsMongoId() itemId: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(40) variant?: string;
  @IsOptional() @IsMongoId() locationId?: string;
}
class MinimumDto extends ShelfKeyDto {
  @IsInt() @Min(0) @Max(1_000_000) minStock: number;
}
class CountDto extends ShelfKeyDto {
  /** Pieces actually on the shelf. */
  @IsInt() @Min(0) @Max(1_000_000) counted: number;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(300) note?: string;
}
class HarvestDto extends ShelfKeyDto {
  @IsInt() @Min(1) @Max(1_000_000) pieces: number;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(300) note?: string;
}
class MovesQuery {
  @IsMongoId() itemId: string;
  @IsOptional() @IsString() @MaxLength(40) variant?: string;
}

@Roles(...TENANT_ROLES)
@UseGuards(ShopGate)
@Controller('shop')
export class ShopController {
  constructor(private readonly shop: ShopService) {}

  /** Everything the Online orders page needs except the order list. */
  @Get()
  async overview(@CurrentUser() me: AuthUser) {
    const t = me.tenantId!;
    const [kpis, channels, listings, shelf, items, locations, restocks] = await Promise.all([
      shopSummary(this.shop, t),
      this.shop.channelList(t),
      this.shop.listingList(t),
      this.shop.shelfBoard(t),
      this.shop.catalog(t),
      this.shop.locations(t),
      this.shop.openRestockRequests(t),
    ]);
    return {
      kpis,
      channelKinds: CHANNEL_KINDS.map((key) => ({ key, label: CHANNEL_LABEL[key] })),
      channels,
      listings,
      shelf,
      items,
      locations,
      multiLocation: locations.filter((l) => l.active).length > 1,
      restocks,
    };
  }

  /* ---------- channels ---------- */

  @Roles(...EDIT)
  @Post('channels')
  createChannel(@CurrentUser() me: AuthUser, @Body() dto: ChannelDto) {
    return this.shop.createChannel(me.tenantId!, me.id, dto);
  }

  @Roles(...EDIT)
  @Patch('channels/:id')
  updateChannel(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UpdateChannelDto) {
    return this.shop.updateChannel(me.tenantId!, id, dto);
  }

  /* ---------- listings ---------- */

  @Roles(...EDIT)
  @Post('listings')
  createListing(@CurrentUser() me: AuthUser, @Body() dto: ListingDto) {
    return this.shop.createListing(me.tenantId!, me.id, dto);
  }

  @Roles(...EDIT)
  @Patch('listings/:id')
  updateListing(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UpdateListingDto) {
    return this.shop.updateListing(me.tenantId!, id, dto);
  }

  /* ---------- orders ---------- */

  @Get('orders')
  orders(@CurrentUser() me: AuthUser) {
    return this.shop.orderList(me.tenantId!);
  }

  @Roles(...EDIT)
  @Post('orders')
  createOrder(@CurrentUser() me: AuthUser, @Body() dto: OrderDto) {
    return this.shop.createOrder(me.tenantId!, me.id, dto);
  }

  @Roles(...EDIT)
  @Patch('orders/:id')
  updateOrder(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: UpdateOrderDto) {
    return this.shop.updateOrder(me.tenantId!, id, dto);
  }

  @Roles(...EDIT)
  @Post('orders/:id/pack')
  pack(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: PackDto) {
    return this.shop.pack(me.tenantId!, me.id, id, dto.locationId);
  }

  @Roles(...EDIT)
  @Post('orders/:id/ship')
  ship(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    return this.shop.ship(me.tenantId!, id);
  }

  @Roles(...EDIT)
  @Post('orders/:id/deliver')
  deliver(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    return this.shop.deliver(me.tenantId!, id);
  }

  @Roles(...EDIT)
  @Post('orders/:id/cancel')
  cancel(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: CancelDto) {
    return this.shop.cancel(me.tenantId!, me.id, id, dto.reason);
  }

  @Roles(...EDIT)
  @Post('orders/:id/return')
  markReturned(@CurrentUser() me: AuthUser, @Param('id') id: string) {
    return this.shop.markReturned(me.tenantId!, id);
  }

  @Roles(...EDIT)
  @Post('orders/:id/return-check')
  checkReturn(@CurrentUser() me: AuthUser, @Param('id') id: string, @Body() dto: ReturnCheckDto) {
    return this.shop.checkReturn(me.tenantId!, me.id, id, dto.result, dto.locationId);
  }

  /* ---------- shelf stock ---------- */

  @Get('shelf/moves')
  moves(@CurrentUser() me: AuthUser, @Query() q: MovesQuery) {
    return this.shop.shelfMoves(me.tenantId!, q.itemId, q.variant);
  }

  @Roles(...EDIT)
  @Post('shelf/minimum')
  setMinimum(@CurrentUser() me: AuthUser, @Body() dto: MinimumDto) {
    return this.shop.setMinimum(me.tenantId!, me.id, dto);
  }

  @Roles(...EDIT)
  @Post('shelf/count')
  count(@CurrentUser() me: AuthUser, @Body() dto: CountDto) {
    return this.shop.countAdjust(me.tenantId!, me.id, dto);
  }

  /** Pieces printed for the shelf, typed by a person until printer harvests feed this. */
  @Roles(...EDIT)
  @Post('shelf/harvest')
  harvest(@CurrentUser() me: AuthUser, @Body() dto: HarvestDto) {
    return this.shop.addShelfHarvest(me.tenantId!, { ...dto, by: me.id, refType: 'manual' });
  }

  @Roles(...EDIT)
  @Post('shelf/restock')
  restock(@CurrentUser() me: AuthUser, @Body() dto: ShelfKeyDto) {
    return this.shop.requestRestock(me.tenantId!, me.id, dto);
  }
}
