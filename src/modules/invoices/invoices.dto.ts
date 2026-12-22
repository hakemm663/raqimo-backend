import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsDateString, IsEnum, IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional,
  IsPositive, IsString, IsUUID, Max, MaxLength, Min, ValidateIf, ValidateNested,
} from 'class-validator';

export const INVOICE_STATUSES = ['draft', 'sent', 'partial', 'paid', 'overdue', 'void'] as const;
export const CURRENCIES = ['EGP', 'USD', 'SAR', 'AED', 'EUR'] as const;

export class InvoiceItemDto {
  @IsOptional() @IsUUID() productId?: string;

  @IsString() @IsNotEmpty() @MaxLength(300) description!: string;

  @IsOptional() @IsString() @MaxLength(300) descriptionAr?: string;

  @IsNumber({ maxDecimalPlaces: 3 }) @IsPositive() @Max(1_000_000) quantity!: number;

  /** This line's own VAT rate (e.g. 0 for a rounding line); omit to use the invoice's rate. */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100) vatRate?: number;

  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(1_000_000_000) unitPrice!: number;

  /**
   * Optional original/cost price for this line. NEVER shown on the invoice or
   * PDF — it feeds product-margin intelligence only. e.g. bought at 7000, sold
   * at 10000 → the CFO knows the 3000 margin without the customer ever seeing it.
   */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) costPrice?: number;
}

export class CreateInvoiceDto {
  @IsOptional() @IsUUID() customerId?: string;

  @IsOptional() @IsEnum(INVOICE_STATUSES) status?: (typeof INVOICE_STATUSES)[number];

  @IsOptional() @IsEnum(CURRENCIES) currency?: (typeof CURRENCIES)[number];

  @IsOptional() @IsDateString() issueDate?: string;

  @IsOptional() @IsDateString() dueDate?: string;

  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) discountAmount?: number;

  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100) vatRate?: number;

  @IsOptional() @IsString() @MaxLength(2000) notes?: string;

  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => InvoiceItemDto)
  items!: InvoiceItemDto[];
}

export class UpdateInvoiceDto {
  @IsOptional() @IsUUID() customerId?: string;
  @IsOptional() @IsEnum(INVOICE_STATUSES) status?: (typeof INVOICE_STATUSES)[number];
  @IsOptional() @IsDateString() issueDate?: string;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsDateString() dueDate?: string | null;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) discountAmount?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100) vatRate?: number;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;

  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => InvoiceItemDto)
  items?: InvoiceItemDto[];
}

export const LIST_STATUS_FILTERS = [...INVOICE_STATUSES, 'open'] as const;

export const SHARE_CHANNELS = ['whatsapp', 'email', 'sms', 'web', 'manual'] as const;
/** POST /invoices/:id/remind — only WhatsApp (through the Social Inbox) for now. */
export class RemindInvoiceDto {
  @IsIn(['whatsapp']) channel!: 'whatsapp';
}

export class RecordShareDto {
  @IsEnum(SHARE_CHANNELS) channel!: (typeof SHARE_CHANNELS)[number];
}

export class ListInvoicesDto {
  /** A status, or "open" for everything still awaiting money (sent/partial/overdue). */
  @IsOptional() @IsEnum(LIST_STATUS_FILTERS) status?: (typeof LIST_STATUS_FILTERS)[number];
  @IsOptional() @IsUUID() customerId?: string;
  @IsOptional() @IsString() @MaxLength(120) search?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
  /** 1-based page (web pagination). Converted to offset when offset is absent. */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
}
