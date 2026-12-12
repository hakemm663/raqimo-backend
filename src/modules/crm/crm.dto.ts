import {
  IsBoolean, IsDateString, IsEnum, IsIn, IsInt, IsISO8601, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min, ValidateIf,
} from 'class-validator';
import { ListQueryDto } from '../../common/dto/list-query.dto';

export const DEAL_STAGES = ['new', 'qualified', 'proposal', 'negotiation', 'won', 'lost'] as const;
export type DealStage = (typeof DEAL_STAGES)[number];
export const ACTIVITY_KINDS = ['call', 'meeting', 'note', 'email', 'whatsapp', 'follow_up'] as const;
const CURRENCIES = ['EGP', 'USD', 'SAR', 'AED', 'EUR'] as const;

export class CreateDealDto {
  @IsString() @MaxLength(200) title!: string;
  @IsOptional() @IsUUID() customerId?: string | null;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(1_000_000_000) value?: number;
  @IsOptional() @IsIn(CURRENCIES as unknown as string[]) currency?: string;
  @IsOptional() @IsEnum(DEAL_STAGES) stage?: DealStage;
  @IsOptional() @IsInt() @Min(0) @Max(100) probability?: number;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsDateString() expectedClose?: string | null;
  @IsOptional() @IsString() @MaxLength(60) source?: string;
  @IsOptional() @IsUUID() ownerUserId?: string | null;
}
export class UpdateDealDto extends CreateDealDto {
  @IsOptional() @IsString() @MaxLength(200) declare title: string;
  @IsOptional() @IsString() @MaxLength(300) lostReason?: string;
}
export class MoveDealDto {
  @IsEnum(DEAL_STAGES) stage!: DealStage;
  @IsOptional() @IsString() @MaxLength(300) lostReason?: string;
}
export class ListDealsDto extends ListQueryDto {
  @IsOptional() @IsEnum(DEAL_STAGES) stage?: DealStage;
  @IsOptional() @IsUUID() customerId?: string;
  @IsOptional() @IsUUID() ownerUserId?: string;
}
export class DealInvoiceDto {
  @IsOptional() @IsDateString() dueDate?: string;
  @IsOptional() @IsIn(['draft', 'sent']) status?: 'draft' | 'sent';
}

export class CreateActivityDto {
  @IsString() @MaxLength(200) title!: string;
  @IsOptional() @IsEnum(ACTIVITY_KINDS) kind?: (typeof ACTIVITY_KINDS)[number];
  @IsOptional() @IsString() @MaxLength(4000) body?: string;
  @IsOptional() @IsUUID() customerId?: string | null;
  @IsOptional() @IsUUID() dealId?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsISO8601() dueAt?: string | null;
  @IsOptional() @IsUUID() assigneeUserId?: string | null;
}
export class UpdateActivityDto extends CreateActivityDto {
  @IsOptional() @IsString() @MaxLength(200) declare title: string;
  /** true marks it done now, false reopens it. */
  @IsOptional() @IsBoolean() done?: boolean;
}
export class ListActivitiesDto extends ListQueryDto {
  @IsOptional() @IsUUID() customerId?: string;
  @IsOptional() @IsUUID() dealId?: string;
  @IsOptional() @IsIn(['open', 'done', 'overdue', 'all']) state?: 'open' | 'done' | 'overdue' | 'all';
  @IsOptional() @IsIn(['me']) assignee?: 'me';
}
