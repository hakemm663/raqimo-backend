import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsBoolean, IsDateString, IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUUID,
  Matches, Max, MaxLength, Min, MinLength, ValidateIf,
} from 'class-validator';
import { ListQueryDto } from '../../common/dto/list-query.dto';

export const PROJECT_STATUSES = ['planning', 'active', 'on_hold', 'done', 'cancelled', 'archived'] as const;
export const TASK_STATUSES = ['backlog', 'todo', 'in_progress', 'review', 'blocked', 'done', 'cancelled'] as const;
export const TASK_PRIORITIES = ['none', 'low', 'medium', 'high', 'urgent'] as const;
export const BOARD_TEMPLATES = ['general', 'software', 'marketing', 'client', 'personal'] as const;
export const MILESTONE_STATUSES = ['upcoming', 'at_risk', 'completed'] as const;
export const DEPENDENCY_KINDS = ['blocks', 'relates'] as const;
/** Attachment types allowed in the private task-files bucket (mirrors the bucket's allow-list). */
export const ATTACHMENT_TYPES: Record<string, string> = {
  'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'text/plain': 'txt', 'text/csv': 'csv',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/zip': 'zip',
};
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const nullableDate = () => ValidateIf((_, v) => v !== null);

class TagsField {
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) @MaxLength(40, { each: true }) tags?: string[];
}

export class CreateProjectDto extends TagsField {
  @IsString() @MinLength(1) @MaxLength(200) name!: string;
  @IsOptional() @IsString() @MaxLength(4000) description?: string | null;
  @IsOptional() @IsUUID() customerId?: string | null;
  @IsOptional() @IsUUID() companyId?: string | null;
  @IsOptional() @IsUUID() dealId?: string | null;
  @IsOptional() @IsUUID() ownerUserId?: string | null;
  @IsOptional() @IsEnum(PROJECT_STATUSES) status?: (typeof PROJECT_STATUSES)[number];
  @IsOptional() @IsEnum(TASK_PRIORITIES) priority?: (typeof TASK_PRIORITIES)[number];
  @IsOptional() @Matches(/^#[0-9A-Fa-f]{6}$/) color?: string;
  @IsOptional() @IsEnum(BOARD_TEMPLATES) boardTemplate?: (typeof BOARD_TEMPLATES)[number];
  @IsOptional() @nullableDate() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) budget?: number | null;
  @IsOptional() @nullableDate() @IsDateString() startDate?: string | null;
  @IsOptional() @nullableDate() @IsDateString() dueDate?: string | null;
}
export class UpdateProjectDto extends CreateProjectDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(200) declare name: string;
}
export class ListProjectsDto extends ListQueryDto {
  @IsOptional() @IsEnum(PROJECT_STATUSES) status?: (typeof PROJECT_STATUSES)[number];
  @IsOptional() @IsUUID() customerId?: string;
}

export class ProjectMemberDto {
  @IsUUID() userId!: string;
  @IsOptional() @IsIn(['lead', 'member']) role?: 'lead' | 'member';
}

export class CreateMilestoneDto {
  @IsString() @MinLength(1) @MaxLength(200) title!: string;
  @Matches(DATE) dueDate!: string;
  @IsOptional() @IsEnum(MILESTONE_STATUSES) status?: (typeof MILESTONE_STATUSES)[number];
}
export class UpdateMilestoneDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(200) title?: string;
  @IsOptional() @Matches(DATE) dueDate?: string;
  @IsOptional() @IsEnum(MILESTONE_STATUSES) status?: (typeof MILESTONE_STATUSES)[number];
}

export class CreateTaskDto extends TagsField {
  @IsString() @MinLength(1) @MaxLength(300) title!: string;
  @IsOptional() @IsString() @MaxLength(4000) description?: string;
  @IsOptional() @IsEnum(TASK_STATUSES) status?: (typeof TASK_STATUSES)[number];
  @IsOptional() @IsEnum(TASK_PRIORITIES) priority?: (typeof TASK_PRIORITIES)[number];
  @IsOptional() @IsUUID() projectId?: string | null;
  @IsOptional() @IsUUID() parentTaskId?: string | null;
  @IsOptional() @IsUUID() dealId?: string | null;
  @IsOptional() @IsUUID() customerId?: string | null;
  @IsOptional() @IsUUID() companyId?: string | null;
  /** Omitted → assigned to the caller. Only owner/admin may assign others (RLS). */
  @IsOptional() @IsUUID() assigneeUserId?: string | null;
  @IsOptional() @nullableDate() @IsDateString() startDate?: string | null;
  @IsOptional() @nullableDate() @IsDateString() dueDate?: string | null;
  @IsOptional() @nullableDate() @Type(() => Number) @IsInt() @Min(0) @Max(100000) estimateMinutes?: number | null;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(1000000) actualMinutes?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(100000) position?: number;
}
export class UpdateTaskDto extends CreateTaskDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(300) declare title: string;
}
export class ListTasksDto extends ListQueryDto {
  @IsOptional() @IsEnum(TASK_STATUSES) status?: (typeof TASK_STATUSES)[number];
  @IsOptional() @IsEnum(TASK_PRIORITIES) priority?: (typeof TASK_PRIORITIES)[number];
  @IsOptional() @IsUUID() projectId?: string;
  /** `top` = only top-level tasks; a UUID = the subtasks of that task. */
  @IsOptional() @ValidateIf((_, v) => v !== 'top') @IsUUID() parentTaskId?: string;
  @IsOptional() @IsIn(['me']) assignee?: 'me';
  @IsOptional() @IsUUID() assigneeUserId?: string;
  @IsOptional() @IsString() @MaxLength(40) tag?: string;
  @IsOptional() @IsIn(['open', 'overdue', 'today', 'week', 'all']) due?: 'open' | 'overdue' | 'today' | 'week' | 'all';
  @IsOptional() @Matches(DATE) dueFrom?: string;
  @IsOptional() @Matches(DATE) dueTo?: string;
}

export class MoveTaskDto {
  @IsEnum(TASK_STATUSES) status!: (typeof TASK_STATUSES)[number];
  /** 0-based position inside the target column (same project). Larger than the column → goes last. */
  @Type(() => Number) @IsInt() @Min(0) @Max(100000) index!: number;
}

export class DependencyDto {
  @IsUUID() dependsOnTaskId!: string;
  @IsOptional() @IsEnum(DEPENDENCY_KINDS) kind?: (typeof DEPENDENCY_KINDS)[number];
}

export class CreateCommentDto {
  @IsString() @MinLength(1) @MaxLength(4000) body!: string;
  @IsOptional() @IsUUID() parentCommentId?: string;
  /** Team member user ids mentioned in the body; non-members are dropped by the database. */
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsUUID('all', { each: true }) mentions?: string[];
}
export class UpdateCommentDto {
  @IsString() @MinLength(1) @MaxLength(4000) body!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsUUID('all', { each: true }) mentions?: string[];
}

export class AttachmentUploadUrlDto {
  @IsIn(Object.keys(ATTACHMENT_TYPES)) contentType!: string;
}
export class CreateAttachmentDto {
  @IsString() @MinLength(1) @MaxLength(400) storagePath!: string;
  @IsString() @MinLength(1) @MaxLength(200) fileName!: string;
  @IsIn(Object.keys(ATTACHMENT_TYPES)) contentType!: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(26214400) sizeBytes?: number;
}

export class CalendarQueryDto {
  @Matches(DATE) from!: string;
  @Matches(DATE) to!: string;
  /** true → only my tasks and follow-ups. */
  @IsOptional() @Transform(({ value }) => value === true || value === 'true' || value === '1') @IsBoolean() mine?: boolean;
}
export class TimelineQueryDto {
  @Matches(DATE) from!: string;
  @Matches(DATE) to!: string;
  @IsOptional() @IsUUID() projectId?: string;
}
