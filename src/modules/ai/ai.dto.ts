import { Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsDateString, IsIn, IsInt, IsOptional,
  IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateNested,
} from 'class-validator';

export class ChatTurnDto {
  @IsIn(['user', 'assistant']) role!: 'user' | 'assistant';
  @IsString() @MaxLength(2000) content!: string;
}

/** The chat's model menu. Keys only — the backend maps them to agent model ids; a free string is refused. */
export const AI_MODEL_CHOICES = ['auto', 'pro', 'fast'] as const;
export type AiModelChoice = (typeof AI_MODEL_CHOICES)[number];
/** gpt-oss reasoning effort (console.groq.com/docs/reasoning). */
export const AI_EFFORTS = ['low', 'medium', 'high'] as const;
export type AiEffort = (typeof AI_EFFORTS)[number];
/** ask = read-only (no action tools); act = may prepare actions for confirmation (the default). */
export const AI_MODES = ['ask', 'act'] as const;
export type AiMode = (typeof AI_MODES)[number];

export class AskDto {
  @IsString() @MinLength(2) @MaxLength(1000) question!: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  /** The app's UI language. Used only when the question has no letters ("?", "500"); otherwise the reply follows the question's language. */
  @IsOptional() @IsIn(['ar', 'en']) locale?: 'ar' | 'en';
  /** The app page the question was asked from (raqimo-web /app/<section>, e.g. "expenses"). Helps the agent pick tools. */
  @IsOptional() @IsString() @Matches(/^[a-z0-9-]{1,40}$/) section?: string;
  /** auto (default) | pro (gpt-oss-120b) | fast (gpt-oss-20b). The agent still falls back to the other model when rate-limited. */
  @IsOptional() @IsIn(AI_MODEL_CHOICES) model?: AiModelChoice;
  /** Reasoning effort. Omitted = low (the token-budget default). */
  @IsOptional() @IsIn(AI_EFFORTS) effort?: AiEffort;
  /** ask = answers only, no actions prepared; act (default) = may prepare actions for confirmation. */
  @IsOptional() @IsIn(AI_MODES) mode?: AiMode;
  /** Pass a conversationId to continue an existing thread. Omit to start a new one. */
  @IsOptional() @IsUUID() conversationId?: string;
  /** Legacy fallback: in-memory history. Ignored when conversationId is provided. */
  @IsOptional() @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => ChatTurnDto)
  history?: ChatTurnDto[];
}

export class ParseInvoiceDto {
  @IsString() @MinLength(3) @MaxLength(1500) transcript!: string;
}

export class WhatsAppReminderDto {
  /** Invoice ID to generate a reminder for. */
  @IsUUID() invoiceId!: string;
  /** Optional extra note to include in the message. */
  @IsOptional() @IsString() @MaxLength(200) note?: string;
  /** 'ar' or 'en'. Defaults to 'ar'. */
  @IsOptional() @IsIn(['ar', 'en']) language?: 'ar' | 'en';
}

export class ListAiHistoryDto {
  @IsOptional() @IsIn(['pending', 'executing', 'executed', 'failed', 'expired', 'rejected'])
  status?: string;

  @IsOptional() @IsString() @Matches(/^[a-z_]{2,48}$/)
  tool?: string;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  limit?: number;
}

export class ListConversationsDto {
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  limit?: number;
  /** Case-insensitive match on the conversation title. */
  @IsOptional() @IsString() @MaxLength(80)
  q?: string;
}

export class RenameConversationDto {
  @IsString() @MinLength(1) @MaxLength(80)
  title!: string;
}
