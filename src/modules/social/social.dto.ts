import { Type } from 'class-transformer';
import {
  IsObject,
  ArrayMaxSize, IsArray, IsBoolean, IsDateString, IsIn, IsInt, IsOptional, IsString, IsUrl, IsUUID, Matches, Max, MaxLength, Min, MinLength, ValidateIf, ValidateNested,
} from 'class-validator';
import { Transform } from 'class-transformer';

const bool = ({ value }: { value: unknown }) => value === true || value === 'true';

/** GET /social/ads/attribution — default: the last 30 days, by source. */
export class AttributionQueryDto {
  @IsOptional() @IsDateString({ strict: true }) from?: string;
  @IsOptional() @IsDateString({ strict: true }) to?: string;
  @IsOptional() @IsIn(['source', 'campaign', 'ad']) group?: 'source' | 'campaign' | 'ad';
}

export class ListConversationsDto {
  @IsOptional() @IsIn(['open', 'closed']) status?: 'open' | 'closed';
  @IsOptional() @IsIn(['whatsapp', 'messenger', 'instagram']) platform?: 'whatsapp' | 'messenger' | 'instagram';
  @IsOptional() @Transform(bool) @IsBoolean() unread?: boolean;
  @IsOptional() @IsIn(['me', 'none']) assigned?: 'me' | 'none';
  /** true → only chats whose customer is waiting for a reply. */
  @IsOptional() @Transform(bool) @IsBoolean() waiting?: boolean;
  /** recent (default) = last message first; waiting = longest-waiting customer first. */
  @IsOptional() @IsIn(['recent', 'waiting']) sort?: 'recent' | 'waiting';
  @IsOptional() @IsString() @MaxLength(120) search?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
}
export class EmbeddedSignupDto {
  /** The `code` FB.login returned (response_type code, Embedded Signup config). */
  @IsString() @MinLength(10) @MaxLength(2000) code!: string;
  /** From the WA_EMBEDDED_SIGNUP window message (event FINISH). Optional: when Meta's
   *  message doesn't arrive, the API finds the WABA from the token's granted assets. */
  @IsOptional() @Matches(/^\d{5,25}$/) wabaId?: string;
  /** Optional: when omitted, the WABA's live (CONNECTED) number is used, else its first. */
  @IsOptional() @Matches(/^\d{5,25}$/) phoneNumberId?: string;
  /** The redirect_uri of the Meta dialog the JS SDK opened (its xd_arbiter URL); the code
   *  exchange must repeat it exactly. Only Meta's xd host or our own domain. */
  @IsOptional() @MaxLength(2000) @Matches(/^https:\/\/(staticxx\.facebook\.com|([a-z0-9-]+\.)*raqmio\.com)\//) redirectUri?: string;
  /** Two-step verification PIN. Omit to let Raqimo set one (stored encrypted). Required if the number already has a PIN. */
  @IsOptional() @Matches(/^\d{6}$/) pin?: string;
}
export class AssignmentRuleDto {
  /** Omit or null for the business default (every channel without its own rule). */
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID() channelId?: string | null;
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsIn(['round_robin', 'least_busy', 'fixed']) strategy?: 'round_robin' | 'least_busy' | 'fixed';
  /** Owners, admins or sales people, in round-robin order (fixed → the first one). */
  @IsArray() @ArrayMaxSize(50) @IsUUID('all', { each: true }) memberIds!: string[];
  @IsOptional() @IsBoolean() preferCustomerOwner?: boolean;
  @IsOptional() @IsBoolean() skipOnLeave?: boolean;
  /** Minutes a customer may wait before the assignee (or managers) are alerted; null = no SLA. */
  @IsOptional() @ValidateIf((_, v) => v !== null) @Type(() => Number) @IsInt() @Min(5) @Max(1440) slaMinutes?: number | null;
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

/**
 * POST /social/posts. `mode` (optional, default: schedule when scheduledAt is set, else draft):
 *  draft    → saved, nothing goes out;
 *  schedule → scheduledAt required, in the future; the jobs runner publishes it;
 *  publish  → published now to the chosen Page / Instagram account (owner/admin only).
 */
export class CreatePostDto extends PostDto {
  @IsOptional() @IsIn(['draft', 'schedule', 'publish']) mode?: 'draft' | 'schedule' | 'publish';
}

export class QuickReplyDto {
  /** Typed after "/" in the inbox: lowercase letters, numbers, - and _. */
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase().replace(/^\//, '') : value))
  @Matches(/^[a-z0-9_-]{1,30}$/, { message: 'Shortcut: 1–30 lowercase letters, numbers, - or _.' }) shortcut!: string;
  @IsString() @MinLength(1) @MaxLength(2000) body!: string;
}

export class ReactDto {
  /** The emoji, or null to remove the reaction. */
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsString() @MaxLength(16) emoji!: string | null;
}
export class AttachmentUploadDto {
  @IsIn(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf', 'video/mp4', 'audio/mpeg', 'audio/ogg']) contentType!: string;
}
export class SendAttachmentDto {
  @IsString() @MaxLength(300) storagePath!: string;
  @IsOptional() @IsString() @MaxLength(1024) caption?: string;
  @IsOptional() @IsString() @MaxLength(120) fileName?: string;
}
export class AvatarsDto {
  @IsArray() @ArrayMaxSize(100) @IsUUID('all', { each: true }) ids!: string[];
}

export class SimulateTurnDto {
  /** lead = the customer, agent = the business / AI. */
  @IsIn(['lead', 'agent']) role!: 'lead' | 'agent';
  @IsString() @MinLength(1) @MaxLength(2000) content!: string;
}
/** POST /ai/simulate-lead — dry-run of the AI salesperson. Nothing is ever sent to anyone. */
export class SimulateLeadDto {
  /** The lead's new message. */
  @IsString() @MinLength(1) @MaxLength(2000) message!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => SimulateTurnDto) history?: SimulateTurnDto[];
  @IsOptional() @IsIn(['whatsapp', 'messenger', 'instagram']) channel?: 'whatsapp' | 'messenger' | 'instagram';
  @IsOptional() @IsString() @MaxLength(120) leadName?: string;
  /** A CRM lead (customers.id) — loads what we already know; required with apply. */
  @IsOptional() @IsUUID() customerId?: string;
  /** true → store the qualification on that lead (lead fields only; no deal, no message). */
  @IsOptional() @IsBoolean() apply?: boolean;
  /** Dry run without a lead: the previous turn's qualification.answers, carried forward (cleaned + capped server-side). */
  @IsOptional() @IsObject() answers?: Record<string, unknown>;
}
