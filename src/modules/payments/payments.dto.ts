import { Type } from 'class-transformer';
import { IsDateString, IsEnum, IsInt, IsNumber, IsOptional, IsPositive, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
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
  @IsOptional() @IsString() @MaxLength(120) search?: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
}
