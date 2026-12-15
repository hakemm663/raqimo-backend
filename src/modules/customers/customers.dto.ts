import { Transform, Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsEmail, IsEnum, IsInt, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
export const LIFECYCLE_STAGES = ['lead', 'prospect', 'customer', 'inactive'] as const;
export type LifecycleStage = (typeof LIFECYCLE_STAGES)[number];
export const LEAD_STATUSES = ['new', 'contacted', 'qualified', 'unqualified'] as const;
export type LeadStatus = (typeof LEAD_STATUSES)[number];
export const CURRENCIES = ['EGP', 'USD', 'SAR', 'AED', 'EUR'] as const;

export class CreateCustomerDto {
  @IsString() @MaxLength(160) name!: string;
  @IsOptional() @IsString() @MaxLength(160) nameAr?: string;
  @IsOptional() @IsString() @MaxLength(40) phone?: string;
  /** '' clears the email on update. */
  @Transform(({ value }) => (typeof value === 'string' && value.trim() === '' ? null : value))
  @IsOptional() @IsEmail() email?: string | null;
  @IsOptional() @IsString() @MaxLength(160) company?: string;
  @IsOptional() @IsString() @MaxLength(400) address?: string;
  @IsOptional() @IsString() @MaxLength(60) taxNumber?: string;
  @IsOptional() @IsEnum(CURRENCIES) currency?: (typeof CURRENCIES)[number];
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
  /** Optional. Left out, the API assigns the next CUST-0000 for this business. */
  @IsOptional() @IsString() @MaxLength(40) code?: string;
  /** CRM: lead → prospect → customer → inactive. Defaults to customer. */
  @IsOptional() @IsEnum(LIFECYCLE_STAGES) lifecycleStage?: LifecycleStage;
  /** Where the contact came from (instagram, referral, walk-in, …). */
  @IsOptional() @IsString() @MaxLength(60) source?: string;
  @IsOptional() @IsUUID() ownerUserId?: string | null;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(40, { each: true }) tags?: string[];
  /** CRM: the company this person works for. */
  @IsOptional() @IsUUID() companyId?: string | null;
  @IsOptional() @IsString() @MaxLength(120) jobTitle?: string;
  /** Lead qualification (leads only): new → contacted → qualified | unqualified. */
  @IsOptional() @IsEnum(LEAD_STATUSES) leadStatus?: LeadStatus;
  /** What the lead could be worth, in the business currency. */
  @IsOptional() @Type(() => Number) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(1_000_000_000) estimatedValue?: number | null;
  /** false = never send this customer automatic payment reminders. */
  @IsOptional() @IsBoolean() paymentReminders?: boolean;
}
export class UpdateCustomerDto extends CreateCustomerDto {
  @IsOptional() @IsString() @MaxLength(160) declare name: string;
}
export class ListCustomersDto {
  @IsOptional() @IsString() @MaxLength(120) search?: string;
  @IsOptional() @IsEnum(LIFECYCLE_STAGES) stage?: LifecycleStage;
  /** Several stages at once, comma-separated (e.g. lead,prospect). */
  @IsOptional() @IsString() @MaxLength(60) stages?: string;
  @IsOptional() @IsEnum(LEAD_STATUSES) leadStatus?: LeadStatus;
  @IsOptional() @IsString() @MaxLength(60) source?: string;
  @IsOptional() @IsUUID() companyId?: string;
  @IsOptional() @IsUUID() ownerUserId?: string;
  /** name (default) | recent | value */
  @IsOptional() @IsEnum(['name', 'recent', 'value', 'score']) sort?: 'name' | 'recent' | 'value' | 'score';
  /** Lead score band (leads/prospects only). */
  @IsOptional() @IsEnum(['hot', 'warm', 'cold']) band?: 'hot' | 'warm' | 'cold';
  /** Accepted for web contract parity. Customers have no archived state
   *  (delete is a hard delete), so this is currently a no-op filter. */
  @IsOptional() @Transform(({ value }) => value === true || value === 'true') @IsBoolean() isArchived?: boolean;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
  /** 1-based page (web pagination). Converted to offset when offset is absent. */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
}
