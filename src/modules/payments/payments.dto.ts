import { Type } from 'class-transformer';
import { IsDateString, IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsPositive, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
export const CURRENCIES = ['EGP', 'USD', 'SAR', 'AED', 'EUR'] as const;
export const PAYMENT_METHODS = ['cash', 'instapay', 'mobile_wallet', 'bank_transfer', 'card', 'cheque', 'other'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];

export class CreatePaymentDto {
  @IsOptional() @IsUUID() invoiceId?: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @IsPositive() amount!: number;
  @IsOptional() @IsEnum(CURRENCIES) currency?: (typeof CURRENCIES)[number];
  @IsOptional() @IsEnum(PAYMENT_METHODS) method?: PaymentMethod;
  @IsOptional() @IsString() @MaxLength(120) reference?: string;
  @IsOptional() @IsDateString() paidAt?: string;
}

/**
 * "Mark paid" from the invoice screen. Captures HOW the money arrived and, when
 * only part is paid now, schedules the remainder so the backend can remind and
 * mark it overdue. Full payment when `amount` covers the outstanding balance.
 */
export class PayInvoiceDto {
  @IsNumber({ maxDecimalPlaces: 2 }) @IsPositive() amount!: number;
  @IsOptional() @IsEnum(PAYMENT_METHODS) method?: PaymentMethod;
  @IsOptional() @IsEnum(CURRENCIES) currency?: (typeof CURRENCIES)[number];
  @IsOptional() @IsString() @MaxLength(120) reference?: string;
  @IsOptional() @IsDateString() paidAt?: string;
  /** If this is a partial payment, when the customer will pay the rest. */
  @IsOptional() @IsDateString() remainderDueDate?: string;
  /** Optional note shown on the scheduled remainder. */
  @IsOptional() @IsString() @MaxLength(200) remainderNote?: string;
}
export class ListPaymentsDto {
  @IsOptional() @IsUUID() invoiceId?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
}
export class CreateExpenseDto {
  @IsOptional() @IsString() @MaxLength(60) category?: string;
  @IsOptional() @IsString() @MaxLength(300) description?: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @IsPositive() amount!: number;
  @IsOptional() @IsEnum(CURRENCIES) currency?: (typeof CURRENCIES)[number];
  @IsOptional() @IsDateString() spentAt?: string;
  @IsOptional() @IsString() @MaxLength(500) receiptUrl?: string;
}
export class UpdatePaymentDto {
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @IsPositive() amount?: number;
  @IsOptional() @IsEnum(PAYMENT_METHODS) method?: PaymentMethod;
  @IsOptional() @IsString() @MaxLength(120) reference?: string;
  @IsOptional() @IsDateString() paidAt?: string;
}
export class UpdateExpenseDto {
  @IsOptional() @IsString() @MaxLength(60) category?: string;
  @IsOptional() @IsString() @MaxLength(300) description?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @IsPositive() amount?: number;
  @IsOptional() @IsDateString() spentAt?: string;
  @IsOptional() @IsString() @MaxLength(500) receiptUrl?: string;
}
export class ListExpensesDto {
  @IsOptional() @IsString() @MaxLength(60) category?: string;
  /** true = only expenses Raqimo flagged as unusual for their category. */
  @IsOptional() @IsIn(['true', 'false']) unusual?: 'true' | 'false';
  @IsOptional() @IsString() @MaxLength(120) search?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
}

export const RECEIPT_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf'] as const;
export const RECEIPT_MAX_BYTES = 8 * 1024 * 1024;

export class ReceiptUploadUrlDto {
  @IsString() @MaxLength(255) fileName!: string;
  @IsEnum(RECEIPT_CONTENT_TYPES, { message: 'Receipts can be JPEG, PNG, WebP, HEIC photos or a PDF.' })
  contentType!: (typeof RECEIPT_CONTENT_TYPES)[number];
  @IsOptional() @IsInt() @Min(1) @Max(RECEIPT_MAX_BYTES, { message: 'Receipts must be 8 MB or smaller.' })
  fileSizeBytes?: number;
}

export class ReceiptCompleteDto {
  @IsString() @MaxLength(512) storagePath!: string;
}

export class ReceiptScanDto {
  /** The photo as base64 (a data: URL prefix is accepted). Clients downscale
   *  to ~1600px JPEG first; the hard cap keeps under the hosting body limit. */
  @IsString() @MaxLength(4_400_000) imageBase64!: string;
  @IsEnum(RECEIPT_CONTENT_TYPES) contentType!: (typeof RECEIPT_CONTENT_TYPES)[number];
}
