import { WORK_MODES } from './hr.dto';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsDateString, IsEmail, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUUID,
  Matches, Max, MaxLength, Min, MinLength, ValidateNested,
} from 'class-validator';

export const EMPLOYMENT_TYPES = ['full_time', 'part_time', 'contract', 'intern'] as const;
export const ACCESS_ROLES = ['admin', 'accountant', 'viewer', 'sales', 'courier', 'staff', 'cashier'] as const;
export const DOC_CATEGORIES = ['contract', 'id', 'certificate', 'other'] as const;
export const PAY_CYCLES = ['monthly', 'biweekly', 'weekly'] as const;

export class EmployeeFieldsDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(120) fullName?: string;
  @IsOptional() @IsString() @MaxLength(40) phone?: string;
  @IsOptional() @IsString() @MaxLength(80) jobTitle?: string;
  @IsOptional() @IsString() @MaxLength(60) department?: string;
  @IsOptional() @IsIn(EMPLOYMENT_TYPES as unknown as string[]) employmentType?: string;
  @IsOptional() @IsDateString() startDate?: string;
  /** On-site check-ins need the workplace; remote ones never ask for a location. */
  @IsOptional() @IsIn(WORK_MODES as unknown as string[]) workMode?: string;
  @IsOptional() @IsIn(ACCESS_ROLES as unknown as string[]) accessRole?: string;
  @IsOptional() @IsUUID() shiftId?: string | null;
  @IsOptional() @IsUUID() managerUserId?: string | null;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(365) annualLeaveDays?: number;
  @IsOptional() @Type(() => Number) @IsNumber() @Min(0) @Max(365) sickLeaveDays?: number;
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) baseSalary?: number | null;
  @IsOptional() @IsIn(PAY_CYCLES as unknown as string[]) payCycle?: string | null;
  @IsOptional() @IsString() @MaxLength(60) bankAccount?: string | null;
}

export class CreateHrEmployeeDto extends EmployeeFieldsDto {
  @IsEmail() email!: string;
  @IsString() @MinLength(1) @MaxLength(120) declare fullName: string;
  @IsIn(ACCESS_ROLES as unknown as string[]) declare accessRole: string;
  /**
   * Also create a Raqimo login and e-mail the sign-in details. Off by default:
   * the owner can record staff (attendance, leave, payroll) without accounts and
   * invite them later with POST /hr/employees/:id/invite.
   */
  @IsOptional() @IsBoolean() inviteToLogin?: boolean;
}

export class ListEmployeesDto {
  @IsOptional() @IsIn(['active', 'archived', 'all']) status?: 'active' | 'archived' | 'all';
}

export class ShiftDto {
  @IsString() @MinLength(1) @MaxLength(80) name!: string;
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) startTime!: string;
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/) endTime!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(7) @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true }) workDays!: number[];
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(240) graceMinutes?: number;
}

export class DocUploadUrlDto {
  @IsUUID() employeeId!: string;
  @IsIn(['application/pdf', 'image/jpeg', 'image/png', 'image/webp']) contentType!: string;
}
export class CreateDocDto {
  @IsString() @MinLength(1) @MaxLength(120) title!: string;
  @IsIn(DOC_CATEGORIES as unknown as string[]) category!: string;
  @IsString() @MaxLength(300) storagePath!: string;
  @IsOptional() @IsDateString() expiresOn?: string;
}

export class GoalDto {
  @IsUUID() employeeId!: string;
  @IsString() @MinLength(1) @MaxLength(160) title!: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @IsDateString() dueDate?: string;
}
export class UpdateGoalDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(160) title?: string;
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  @IsOptional() @IsDateString() dueDate?: string;
  @IsOptional() @IsIn(['active', 'done', 'cancelled']) status?: string;
}
export class GoalProgressDto {
  @Type(() => Number) @IsInt() @Min(0) @Max(100) progress!: number;
}
export class ReviewDto {
  @IsUUID() employeeId!: string;
  @IsString() @MinLength(1) @MaxLength(40) period!: string;
  @Type(() => Number) @IsInt() @Min(1) @Max(5) rating!: number;
  @IsOptional() @IsString() @MaxLength(2000) strengths?: string;
  @IsOptional() @IsString() @MaxLength(2000) improvements?: string;
}
export class EmployeeQueryDto {
  @IsOptional() @IsUUID() employeeId?: string;
}

export class PayLineDto {
  @IsUUID() employeeId!: string;
  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100_000_000) gross!: number;
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) deductions?: number;
}

export class CreatePayslipDto {
  @IsUUID() employeeId!: string;
  @Matches(/^\d{4}-\d{2}$/) periodMonth!: string;
  @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) gross!: number;
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) deductions?: number;
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
  @IsOptional() @IsDateString() paidAt?: string;
}

/** Record a month's salaries as paid: everyone with a salary, or only the people listed. */
export class PayMonthDto {
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/) month!: string;
  @IsDateString() paidAt!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => PayLineDto) lines?: PayLineDto[];
}

export class ListPayslipsDto {
  @IsOptional() @Matches(/^\d{4}-\d{2}$/) month?: string;
}
