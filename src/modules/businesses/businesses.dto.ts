import { IsEmail, IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
export const CURRENCIES = ['EGP', 'USD', 'SAR', 'AED', 'EUR'] as const;

/** Logo upload: mime types and size the backend and the storage bucket both allow. */
// SVG is not accepted: it can carry script, and logos are embedded in PDFs and
// public invoice pages.
export const LOGO_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const LOGO_MAX_BYTES = 5 * 1024 * 1024; // 5 MB

export class CreateBusinessDto {
  @IsString() @MaxLength(160) name!: string;
  @IsOptional() @IsString() @MaxLength(160) nameAr?: string;
  /** Business owner's name — printed on invoices. */
  @IsOptional() @IsString() @MaxLength(255) ownerName?: string;
  @IsOptional() @IsString() @MaxLength(255) ownerNameAr?: string;
  @IsOptional() @IsString() @MaxLength(60) taxNumber?: string;
  @IsOptional() @IsString() @MaxLength(60) commercialRegister?: string;
  @IsOptional() @IsString() @MaxLength(40) phone?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() @MaxLength(400) address?: string;
  @IsOptional() @IsEnum(CURRENCIES) defaultCurrency?: (typeof CURRENCIES)[number];
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100) defaultVatRate?: number;
  @IsOptional() @IsString() @MaxLength(120) bankName?: string;
  @IsOptional() @IsString() @MaxLength(60) bankAccountNumber?: string;
  @IsOptional() @IsString() @MaxLength(60) bankIban?: string;
  @IsOptional() @IsString() @MaxLength(120) instapayHandle?: string;
  @IsOptional() @IsString() @MaxLength(40) walletNumber?: string;
  /** A short line at the bottom of till and return receipts (return policy, thank-you note). */
  @IsOptional() @IsString() @MaxLength(300) receiptFooter?: string;
}
export class UpdateBusinessDto extends CreateBusinessDto {
  @IsOptional() @IsString() @MaxLength(160) declare name: string;
}

export class LogoUploadUrlDto {
  @IsString() @MaxLength(255) fileName!: string;
  @IsIn(LOGO_CONTENT_TYPES as unknown as string[], { message: 'Logo must be a PNG, JPEG or WebP image.' })
  contentType!: (typeof LOGO_CONTENT_TYPES)[number];
  @IsInt() @Min(1) @Max(LOGO_MAX_BYTES, { message: 'Logo must be 5 MB or smaller.' })
  fileSizeBytes!: number;
}

export class LogoCompleteDto {
  @IsString() @MaxLength(512) storagePath!: string;
}
