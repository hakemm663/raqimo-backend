import { Type } from 'class-transformer';
import {
  ArrayMinSize, IsArray, IsDateString, IsEnum, IsInt, IsNumber, IsOptional,
  IsPositive, IsString, IsUUID, Max, MaxLength, Min, ValidateNested,
} from 'class-validator';

export const INVOICE_STATUSES = ['draft', 'sent', 'partial', 'paid', 'overdue', 'void'] as const;
export const CURRENCIES = ['EGP', 'USD', 'SAR', 'AED', 'EUR'] as const;

export class InvoiceItemDto {
  @IsOptional() @IsUUID() productId?: string;

  @IsString() @MaxLength(300) description!: string;

  @IsOptional() @IsString() @MaxLength(300) descriptionAr?: string;

  @IsNumber({ maxDecimalPlaces: 3 }) @IsPositive() quantity!: number;

  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) unitPrice!: number;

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

  @IsArray() @ArrayMinSize(1) @ValidateNested({ each: true }) @Type(() => InvoiceItemDto)
  items!: InvoiceItemDto[];
}

export class UpdateInvoiceDto {
  @IsOptional() @IsUUID() customerId?: string;
  @IsOptional() @IsEnum(INVOICE_STATUSES) status?: (typeof INVOICE_STATUSES)[number];
  @IsOptional() @IsDateString() issueDate?: string;
  @IsOptional() @IsDateString() dueDate?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) discountAmount?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100) vatRate?: number;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;

  @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => InvoiceItemDto)
  items?: InvoiceItemDto[];
}

export class ListInvoicesDto {
  @IsOptional() @IsEnum(INVOICE_STATUSES) status?: (typeof INVOICE_STATUSES)[number];
  @IsOptional() @IsUUID() customerId?: string;
  @IsOptional() @IsString() @MaxLength(120) search?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
  /** 1-based page (web pagination). Converted to offset when offset is absent. */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
}
