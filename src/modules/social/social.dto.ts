import { Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsBoolean, IsDateString, IsIn, IsInt, IsOptional, IsString, IsUrl, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateIf,
} from 'class-validator';
import { Transform } from 'class-transformer';

const bool = ({ value }: { value: unknown }) => value === true || value === 'true';

export class ListConversationsDto {
  @IsOptional() @IsIn(['open', 'closed']) status?: 'open' | 'closed';
  @IsOptional() @IsIn(['whatsapp', 'messenger', 'instagram']) platform?: 'whatsapp' | 'messenger' | 'instagram';
  @IsOptional() @Transform(bool) @IsBoolean() unread?: boolean;
  @IsOptional() @IsIn(['me', 'none']) assigned?: 'me' | 'none';
  @IsOptional() @IsString() @MaxLength(120) search?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}
export class UpdateConversationDto {
  @IsOptional() @IsIn(['open', 'closed']) status?: 'open' | 'closed';
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID() assignedUserId?: string | null;
  @IsOptional() @IsBoolean() aiPaused?: boolean;
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID() customerId?: string | null;
}
export class SendMessageDto {
  @IsString() @MinLength(1) @MaxLength(4096) text!: string;
}
export class SendTemplateDto {
  @IsString() @Matches(/^[a-z0-9_]{1,512}$/) name!: string;
  @IsString() @Matches(/^[a-z]{2,3}(_[A-Z]{2})?$/) language!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsString({ each: true }) @MaxLength(1024, { each: true }) params?: string[];
}
export class ApproveDraftDto {
  @IsOptional() @IsString() @MaxLength(4096) text?: string;
}
export class ChannelSettingsDto {
  @IsOptional() @IsIn(['off', 'suggest', 'auto']) aiMode?: 'off' | 'suggest' | 'auto';
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(2000) aiInstructions?: string | null;
}
export class PostDto {
  @IsOptional() @IsString() @MaxLength(2200) caption?: string;
  @IsOptional() @ValidateIf((_, v) => v !== null && v !== '') @IsUrl({ protocols: ['https'], require_protocol: true }) mediaUrl?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null && v !== '') @IsUrl({ require_protocol: true }) linkUrl?: string | null;
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsUUID('all', { each: true }) channelIds?: string[];
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsDateString() scheduledAt?: string | null;
}
export class UpdatePostDto extends PostDto {}

export class QuickReplyDto {
  /** Typed after "/" in the inbox: lowercase letters, numbers, - and _. */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase().replace(/^\//, '') : value))
  @Matches(/^[a-z0-9_-]{1,30}$/, { message: 'Shortcut: 1–30 lowercase letters, numbers, - or _.' }) shortcut!: string;
  @IsString() @MinLength(1) @MaxLength(2000) body!: string;
}
