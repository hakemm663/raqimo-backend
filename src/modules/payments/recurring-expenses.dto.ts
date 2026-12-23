import { IsDateString, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';

export const COST_FREQUENCIES = ['weekly', 'monthly', 'quarterly', 'yearly'] as const;

export class CreateRecurringExpenseDto {
  @IsString() @MinLength(1) @MaxLength(120) name!: string;
  @IsOptional() @IsString() @MaxLength(60) category?: string;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(1_000_000_000) amount!: number;
  @IsOptional() @IsIn(COST_FREQUENCIES) frequency?: (typeof COST_FREQUENCIES)[number];
  /** First payment. A date in the last year records the periods since then. */
  @IsDateString({ strict: true }) startDate!: string;
  @IsOptional() @IsDateString({ strict: true }) endDate?: string | null;
  /** Days before the due date to remind the owner; 0 turns the reminder off. */
  @IsOptional() @IsInt() @Min(0) @Max(30) remindDays?: number;
}

export class UpdateRecurringExpenseDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(120) name?: string;
  @IsOptional() @IsString() @MaxLength(60) category?: string;
  /** Applies from the next period; recorded expenses keep their amount. */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(1_000_000_000) amount?: number;
  @IsOptional() @IsIn(COST_FREQUENCIES) frequency?: (typeof COST_FREQUENCIES)[number];
  @IsOptional() @IsDateString({ strict: true }) startDate?: string;
  @IsOptional() @IsDateString({ strict: true }) endDate?: string | null;
  @IsOptional() @IsInt() @Min(0) @Max(30) remindDays?: number;
  @IsOptional() @IsIn(['active', 'paused']) status?: 'active' | 'paused';
}
