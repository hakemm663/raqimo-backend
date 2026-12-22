import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateNested,
} from 'class-validator';
import { TASK_PRIORITIES } from './work.dto';

export const MEMBER_ROLES = ['owner', 'admin', 'accountant', 'viewer', 'sales', 'courier', 'staff', 'cashier'] as const;
export const TEMPLATE_TRIGGERS = ['deal_won', 'invoice_paid', 'manual'] as const;
export type TemplateTrigger = (typeof TEMPLATE_TRIGGERS)[number];

export class TemplateItemDto {
  @IsString() @MinLength(1) @MaxLength(200) title!: string;
  /** Member (access) role. Leave out for "anyone" (falls back to the owner). */
  @IsOptional() @IsIn(MEMBER_ROLES as unknown as string[]) role?: (typeof MEMBER_ROLES)[number] | null;
  /** Assignment hint matched against team job titles / departments first, e.g. "Designer", "Onboarding". */
  @IsOptional() @IsString() @MaxLength(80) jobTitle?: string | null;
  /** Only create this step when it applies, e.g. "wants_social_setup" (lead answer or the deal/invoice mentions "social"). */
  @IsOptional() @IsString() @MaxLength(60) @Matches(/^[a-z0-9_]+$/) condition?: string | null;
  @IsInt() @Min(0) @Max(365) dueDays!: number;
  @IsOptional() @IsIn(TASK_PRIORITIES as unknown as string[]) priority?: (typeof TASK_PRIORITIES)[number];
  @IsOptional() @IsString() @MaxLength(2000) description?: string | null;
  @IsOptional() @IsInt() @Min(0) @Max(100000) estimateMinutes?: number | null;
}

export class CreateTaskTemplateDto {
  @IsString() @MinLength(1) @MaxLength(120) name!: string;
  @IsOptional() @IsIn(TEMPLATE_TRIGGERS as unknown as string[]) trigger?: TemplateTrigger;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(30) @ValidateNested({ each: true }) @Type(() => TemplateItemDto) items!: TemplateItemDto[];
}

export class UpdateTaskTemplateDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(120) name?: string;
  @IsOptional() @IsIn(TEMPLATE_TRIGGERS as unknown as string[]) trigger?: TemplateTrigger;
  @IsOptional() @IsBoolean() active?: boolean;
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(30) @ValidateNested({ each: true }) @Type(() => TemplateItemDto) items?: TemplateItemDto[];
}

export class ListTaskTemplatesDto {
  @IsOptional() @IsIn(TEMPLATE_TRIGGERS as unknown as string[]) trigger?: TemplateTrigger;
}

export class AssignSuggestDto {
  @IsOptional() @IsString() @MaxLength(60) role?: string;
}

export class AssignSmartDto {
  @IsOptional() @IsString() @MaxLength(60) role?: string;
  /** Leave someone out (e.g. they just declined it). */
  @IsOptional() @IsUUID() excludeUserId?: string;
}
