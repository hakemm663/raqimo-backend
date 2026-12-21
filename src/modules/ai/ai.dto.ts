import { Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsDateString, IsIn, IsInt, IsOptional,
  IsString, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateNested,
} from 'class-validator';

export class ChatTurnDto {
  @IsIn(['user', 'assistant']) role!: 'user' | 'assistant';
  @IsString() @MaxLength(2000) content!: string;
}

export class AskDto {
  @IsString() @MinLength(2) @MaxLength(1000) question!: string;
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  /** The app's UI language. Used only when the question has no letters ("?", "500"); otherwise the reply follows the question's language. */
  @IsOptional() @IsIn(['ar', 'en']) locale?: 'ar' | 'en';
  /** The app page the question was asked from (raqimo-web /app/<section>, e.g. "expenses"). Helps the agent pick tools. */
  @IsOptional() @IsString() @Matches(/^[a-z0-9-]{1,40}$/) section?: string;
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

  @IsOptional() @Type(() => Number) @IsInt() @Min(1)
  page?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100)
  limit?: number;
}
