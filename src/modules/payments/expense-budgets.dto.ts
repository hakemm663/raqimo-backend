import { IsBoolean, IsDateString, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';

export class CreateBudgetDto {
  /** Expense category; omit or null for a budget on all spending. */
  @IsOptional() @IsString() @MaxLength(60) category?: string | null;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(1_000_000_000) amount!: number;
  /** Warn at this % of the budget (50–100, default 80). */
  @IsOptional() @IsInt() @Min(50) @Max(100) alertPct?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}

export class UpdateBudgetDto {
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0.01) @Max(1_000_000_000) amount?: number;
  @IsOptional() @IsInt() @Min(50) @Max(100) alertPct?: number;
  @IsOptional() @IsBoolean() active?: boolean;
}

export class BudgetStatusQueryDto {
  /** Any date in the month to report (default: this month). */
  @IsOptional() @IsDateString({ strict: true }) month?: string;
}
