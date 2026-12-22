import { plainToInstance, Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, IsUrl, Matches, Max, MaxLength, Min, MinLength,
  registerDecorator, ValidateIf, ValidateNested, ValidationOptions,
} from 'class-validator';

export const AI_AUTONOMY = ['suggest', 'approve', 'auto'] as const;
export type AiAutonomy = (typeof AI_AUTONOMY)[number];

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/** A plain JSON object no bigger than `maxBytes` once serialised and no deeper than `maxDepth`. */
function IsSmallJsonObject(maxBytes: number, maxDepth: number, options?: ValidationOptions) {
  return (object: object, propertyName: string) => registerDecorator({
    name: 'isSmallJsonObject', target: object.constructor, propertyName, options: {
      message: `${propertyName} must be a JSON object under ${Math.round(maxBytes / 1024)} KB.`, ...options,
    },
    validator: {
      validate(value: unknown) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
        const depth = (v: unknown, d: number): boolean => {
          if (d > maxDepth) return false;
          if (v && typeof v === 'object') return Object.values(v as object).every((x) => depth(x, d + 1));
          return true;
        };
        try { return depth(value, 0) && Buffer.byteLength(JSON.stringify(value), 'utf8') <= maxBytes; } catch { return false; }
      },
    },
  });
}

/** One question the AI salesperson asks a lead. `key` is the answers-object key (snake_case). */
export class QualifyingQuestionDto {
  @Matches(/^[a-z][a-z0-9_]{0,39}$/, { message: 'key: 1–40 lowercase letters, numbers or _ (starts with a letter).' }) key!: string;
  @Transform(trim) @IsString() @MinLength(3) @MaxLength(300) question!: string;
  @IsOptional() @IsBoolean() required?: boolean;
}

/**
 * PUT /businesses/profile — partial update. qualifyingQuestions accepts plain strings
 * (the web form) or {key, question, required?} objects; strings get a key derived from
 * their position (q1, q2 …) and both are stored as [{key, question, required}].
 */
export class UpdateBusinessProfileDto {
  @IsOptional() @ValidateIf((_, v) => v !== null && v !== '')
  @IsUrl({ protocols: ['https'], require_protocol: true, require_tld: true }, { message: 'websiteUrl must be a full https:// address.' })
  @MaxLength(2048) websiteUrl?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @Transform(trim) @IsString() @MaxLength(8000) about?: string | null;
  @IsOptional() @ValidateIf((_, v) => v !== null) @Transform(trim) @IsString() @MaxLength(4000) idealCustomer?: string | null;
  @IsOptional() @IsArray() @ArrayMaxSize(30)
  @Transform(({ value }) => Array.isArray(value)
    ? value.map((q, i) => (typeof q === 'string'
      ? plainToInstance(QualifyingQuestionDto, { key: `q${i + 1}`, question: q })
      : q && typeof q === 'object' ? plainToInstance(QualifyingQuestionDto, q) : q))
    : value)
  @ValidateNested({ each: true })
  qualifyingQuestions?: QualifyingQuestionDto[];
  /** Free-form playbook (pitch, offers, objections, closing, auto_send_payment_links …). ≤ 32 KB, depth ≤ 6. */
  @IsOptional() @IsObject() @IsSmallJsonObject(32 * 1024, 6) salesPlaybook?: Record<string, unknown>;
  /** Only the owner may change this (DB trigger enforces it as well). */
  @IsOptional() @IsIn(AI_AUTONOMY as unknown as string[]) aiAutonomy?: AiAutonomy;
}

export class LearnWebsiteDto {
  /** Omit to learn the saved websiteUrl. */
  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true, require_tld: true }, { message: 'url must be a public https:// address.' })
  @MaxLength(2048) url?: string;
}

export class KnowledgeSearchDto {
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(300) q!: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(20) limit?: number;
}

export class ListKnowledgeDto {
  @IsOptional() @IsIn(['page', 'product', 'faq', 'policy', 'manual']) kind?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
}

export class ManualKnowledgeDto {
  @Transform(trim) @IsString() @MinLength(2) @MaxLength(300) title!: string;
  @Transform(trim) @IsString() @MinLength(10) @MaxLength(20000) content!: string;
  @IsOptional() @IsIn(['product', 'faq', 'policy', 'manual']) kind?: 'product' | 'faq' | 'policy' | 'manual';
}
