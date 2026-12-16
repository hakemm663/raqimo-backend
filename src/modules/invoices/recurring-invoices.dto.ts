import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsDateString, IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min, ValidateNested,
} from 'class-validator';
import { ListQueryDto } from '../../common/dto/list-query.dto';
import { InvoiceItemDto } from './invoices.dto';

export const RECURRING_FREQUENCIES = ['weekly', 'monthly', 'quarterly', 'yearly'] as const;
const CURRENCIES = ['EGP', 'USD', 'SAR', 'AED', 'EUR'] as const;

export class CreateRecurringInvoiceDto {
  @IsUUID() customerId!: string;
  @IsString() @MaxLength(120) name!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => InvoiceItemDto) items!: InvoiceItemDto[];
  @IsEnum(RECURRING_FREQUENCIES) frequency!: (typeof RECURRING_FREQUENCIES)[number];
  @IsOptional() @IsInt() @Min(1) @Max(12) intervalCount?: number;
  /** First invoice date (today or later). */
  @IsDateString({ strict: true }) startDate!: string;
  @IsOptional() @IsDateString({ strict: true }) endDate?: string | null;
  @IsOptional() @IsInt() @Min(1) @Max(1000) maxOccurrences?: number | null;
  @IsOptional() @IsIn(['draft', 'sent']) issueAs?: 'draft' | 'sent';
  @IsOptional() @IsInt() @Min(0) @Max(365) dueDays?: number;
  @IsOptional() @IsEnum(CURRENCIES) currency?: (typeof CURRENCIES)[number] | null;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100) vatRate?: number | null;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(1_000_000_000) discountAmount?: number;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string | null;
}

export class UpdateRecurringInvoiceDto {
  @IsOptional() @IsString() @MaxLength(120) name?: string;
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => InvoiceItemDto) items?: InvoiceItemDto[];
  @IsOptional() @IsEnum(RECURRING_FREQUENCIES) frequency?: (typeof RECURRING_FREQUENCIES)[number];
  @IsOptional() @IsInt() @Min(1) @Max(12) intervalCount?: number;
  @IsOptional() @IsDateString({ strict: true }) startDate?: string;
  @IsOptional() @IsDateString({ strict: true }) endDate?: string | null;
  @IsOptional() @IsInt() @Min(1) @Max(1000) maxOccurrences?: number | null;
  @IsOptional() @IsIn(['draft', 'sent']) issueAs?: 'draft' | 'sent';
  @IsOptional() @IsInt() @Min(0) @Max(365) dueDays?: number;
  @IsOptional() @IsEnum(CURRENCIES) currency?: (typeof CURRENCIES)[number] | null;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100) vatRate?: number | null;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(1_000_000_000) discountAmount?: number;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string | null;
  /** Pause or resume. Resuming never back-fills missed periods. */
  @IsOptional() @IsIn(['active', 'paused']) status?: 'active' | 'paused';
}

export class ListRecurringInvoicesDto extends ListQueryDto {
  @IsOptional() @IsIn(['active', 'paused', 'ended']) status?: 'active' | 'paused' | 'ended';
  @IsOptional() @IsUUID() customerId?: string;
}
