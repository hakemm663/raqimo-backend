import { Type } from 'class-transformer';
import { IsDateString, IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { ListQueryDto } from '../../common/dto/list-query.dto';

export const PROJECT_STATUSES = ['planning', 'active', 'on_hold', 'done', 'cancelled'] as const;
export const TASK_STATUSES = ['backlog', 'todo', 'in_progress', 'review', 'blocked', 'done'] as const;
export const TASK_PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;

export class CreateProjectDto {
  @IsString() @MaxLength(200) name!: string;
  @IsOptional() @IsUUID() customerId?: string | null;
  @IsOptional() @IsUUID() dealId?: string | null;
  @IsOptional() @IsEnum(PROJECT_STATUSES) status?: (typeof PROJECT_STATUSES)[number];
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) budget?: number | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsDateString() startDate?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsDateString() dueDate?: string | null;
}
export class UpdateProjectDto extends CreateProjectDto {
  @IsOptional() @IsString() @MaxLength(200) declare name: string;
}
export class ListProjectsDto extends ListQueryDto {
  @IsOptional() @IsEnum(PROJECT_STATUSES) status?: (typeof PROJECT_STATUSES)[number];
  @IsOptional() @IsUUID() customerId?: string;
}

export class CreateTaskDto {
  @IsString() @MaxLength(300) title!: string;
  @IsOptional() @IsString() @MaxLength(4000) description?: string;
  @IsOptional() @IsEnum(TASK_STATUSES) status?: (typeof TASK_STATUSES)[number];
  @IsOptional() @IsEnum(TASK_PRIORITIES) priority?: (typeof TASK_PRIORITIES)[number];
  @IsOptional() @IsUUID() projectId?: string | null;
  @IsOptional() @IsUUID() dealId?: string | null;
  @IsOptional() @IsUUID() customerId?: string | null;
  /** Omitted → assigned to the caller. Only owner/admin may assign others (RLS). */
  @IsOptional() @IsUUID() assigneeUserId?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsDateString() dueDate?: string | null;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(100000) position?: number;
}
export class UpdateTaskDto extends CreateTaskDto {
  @IsOptional() @IsString() @MaxLength(300) declare title: string;
}
export class ListTasksDto extends ListQueryDto {
  @IsOptional() @IsEnum(TASK_STATUSES) status?: (typeof TASK_STATUSES)[number];
  @IsOptional() @IsUUID() projectId?: string;
  @IsOptional() @IsIn(['me']) assignee?: 'me';
  @IsOptional() @IsIn(['open', 'overdue', 'today', 'all']) due?: 'open' | 'overdue' | 'today' | 'all';
}
