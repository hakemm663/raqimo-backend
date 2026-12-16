import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsDateString, IsEnum, IsIn, IsNotEmpty, IsNumber, IsOptional, IsPositive, IsString,
  IsUUID, Max, MaxLength, Min, NotEquals, ValidateNested,
} from 'class-validator';
import { ListQueryDto } from '../../common/dto/list-query.dto';

export const ORDER_CHANNELS = ['manual', 'pos', 'online', 'social', 'whatsapp'] as const;
export const ORDER_STATUSES = ['draft', 'confirmed', 'fulfilling', 'ready', 'dispatched', 'delivered', 'cancelled'] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];
export const STOCK_REASONS = ['purchase', 'adjustment', 'return'] as const;
const CURRENCIES = ['EGP', 'USD', 'SAR', 'AED', 'EUR'] as const;

export class OrderItemDto {
  @IsOptional() @IsUUID() productId?: string;
  @IsString() @IsNotEmpty() @MaxLength(300) description!: string;
  @IsNumber({ maxDecimalPlaces: 3 }) @IsPositive() @Max(1_000_000) quantity!: number;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(1_000_000_000) unitPrice!: number;
}

export class CreateOrderDto {
  @IsOptional() @IsUUID() customerId?: string | null;
  @IsOptional() @IsUUID() dealId?: string | null;
  @IsOptional() @IsEnum(ORDER_CHANNELS) channel?: (typeof ORDER_CHANNELS)[number];
  /** draft keeps stock untouched; anything live takes tracked items out of stock. */
  @IsOptional() @IsIn(['draft', 'confirmed', 'delivered']) status?: 'draft' | 'confirmed' | 'delivered';
  @IsOptional() @IsIn(CURRENCIES as unknown as string[]) currency?: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => OrderItemDto)
  items!: OrderItemDto[];
}
export class UpdateOrderDto {
  @IsOptional() @IsUUID() customerId?: string | null;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  /** Replaces all lines (only while the order is not yet dispatched). */
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => OrderItemDto)
  items?: OrderItemDto[];
}
export class OrderStatusDto {
  @IsEnum(ORDER_STATUSES) status!: OrderStatus;
}
export class ListOrdersDto extends ListQueryDto {
  @IsOptional() @IsEnum(ORDER_STATUSES) status?: OrderStatus;
  @IsOptional() @IsEnum(ORDER_CHANNELS) channel?: (typeof ORDER_CHANNELS)[number];
  @IsOptional() @IsUUID() customerId?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
}
export class OrderInvoiceDto {
  @IsOptional() @IsDateString() dueDate?: string;
  @IsOptional() @IsIn(['draft', 'sent', 'paid_now']) mode?: 'draft' | 'sent' | 'paid_now';
  /** With mode=paid_now: how the customer paid at the counter. */
  @IsOptional() @IsIn(['cash', 'instapay', 'mobile_wallet', 'bank_transfer', 'card', 'cheque', 'other'])
  paymentMethod?: 'cash' | 'instapay' | 'mobile_wallet' | 'bank_transfer' | 'card' | 'cheque' | 'other';
  /** A discount on the whole sale, in money, before VAT (0 to the subtotal; checked in the database). */
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(1_000_000_000) discount?: number;
}

export class StockMovementDto {
  @IsUUID() productId!: string;
  /** Positive adds stock (purchase/return), negative removes it (adjustment). */
  @IsNumber({ maxDecimalPlaces: 3 }) @NotEquals(0) @Min(-1_000_000) @Max(1_000_000) qtyChange!: number;
  @IsEnum(STOCK_REASONS) reason!: (typeof STOCK_REASONS)[number];
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}
export class ListStockDto extends ListQueryDto {
  @IsOptional() @IsUUID() productId?: string;
}

/** Opening a till shift: the cash already in the drawer. */
export class OpenShiftDto {
  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(10_000_000) openingCash!: number;
}

/** Closing a till shift: the cash counted in the drawer, and an optional note. */
export class CloseShiftDto {
  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(10_000_000) countedCash!: number;

  @IsOptional() @IsString() @MaxLength(500) notes?: string;
}

export const REFUND_METHODS = ['cash', 'card', 'instapay', 'mobile_wallet', 'bank_transfer', 'other'] as const;
export type RefundMethod = (typeof REFUND_METHODS)[number];

/** One line of the original sale the customer brings back. */
export class ReturnLineDto {
  @IsUUID() orderItemId!: string;
  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 3 }) @IsPositive() @Max(1_000_000) quantity!: number;
}

/** Looking a sale up for a return: its invoice or order number. */
export class ReturnLookupDto {
  @IsString() @IsNotEmpty() @MaxLength(40) code!: string;
}

/** A refund against the original sale. */
export class PosReturnDto {
  @IsUUID() orderId!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => ReturnLineDto)
  lines!: ReturnLineDto[];
  @IsIn(REFUND_METHODS) method!: RefundMethod;
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}

/** An exchange: return lines of one sale and pay a new order with that credit first. */
export class PosExchangeDto {
  @IsUUID() returnOrderId!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => ReturnLineDto)
  lines!: ReturnLineDto[];
  @IsUUID() newOrderId!: string;
  /** How any difference is paid (or given back). */
  @IsIn(REFUND_METHODS) method!: RefundMethod;
  @IsOptional() @IsString() @MaxLength(300) reason?: string;
}
