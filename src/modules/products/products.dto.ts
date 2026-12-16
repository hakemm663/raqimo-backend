import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsUrl, IsEnum, IsNumber, IsOptional, IsString, IsInt, Max, MaxLength, Min, MinLength,
  ValidateNested,
} from 'class-validator';

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export const CURRENCIES = ['EGP', 'USD', 'SAR', 'AED', 'EUR'] as const;
export const UNITS = ['unit', 'hour', 'day', 'kg', 'litre', 'piece', 'service'] as const;

export class CreateProductDto {
  @IsString() @MaxLength(200) name!: string;

  @IsOptional() @IsString() @MaxLength(200) nameAr?: string;

  @IsOptional() @IsEnum(UNITS) unit?: string;

  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) unitPrice!: number;

  /** Default cost/original price — private, used for margin intelligence. */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) costPrice?: number;

  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100) vatRate?: number;

  @IsOptional() @IsBoolean() isActive?: boolean;

  /** Barcode or the shop's own code; the till sells by scanning it. Empty clears it. */
  @IsOptional() @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value)) @IsString() @MaxLength(64) sku?: string;

  /** Count stock for this product (sales and returns move it through the stock ledger). */
  @IsOptional() @IsBoolean() trackStock?: boolean;

  /** Reorder point: at or below it the product shows as low stock (default 5). */
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000) lowStockThreshold?: number;

  /** Let the till sell it even when the count says zero. */
  @IsOptional() @IsBoolean() allowNegativeStock?: boolean;

  /** Group shown as a filter at the till ("Shirts", "Vitamins"). Empty clears it. */
  @IsOptional() @Transform(trim) @IsString() @MaxLength(80) collection?: string;

  /** A photo link (http/https). Upload a photo with /products/:id/image instead to store it with us. */
  @IsOptional() @Transform(trim) @IsUrl({ protocols: ['http', 'https'], require_protocol: true }) @MaxLength(1000) imageUrl?: string;
}

export class UpdateProductDto {
  @IsOptional() @IsString() @MaxLength(200) name?: string;

  @IsOptional() @IsString() @MaxLength(200) nameAr?: string;

  @IsOptional() @IsEnum(UNITS) unit?: string;

  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) unitPrice?: number;

  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) costPrice?: number;

  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100) vatRate?: number;

  @IsOptional() @IsBoolean() isActive?: boolean;

  /** Barcode or the shop's own code; the till sells by scanning it. Empty clears it. */
  @IsOptional() @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value)) @IsString() @MaxLength(64) sku?: string;

  /** Count stock for this product (sales and returns move it through the stock ledger). */
  @IsOptional() @IsBoolean() trackStock?: boolean;

  /** Reorder point: at or below it the product shows as low stock (default 5). */
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000) lowStockThreshold?: number;

  /** Let the till sell it even when the count says zero. */
  @IsOptional() @IsBoolean() allowNegativeStock?: boolean;

  /** Group shown as a filter at the till. Empty clears it; sizes/colours follow their style. */
  @IsOptional() @Transform(trim) @IsString() @MaxLength(80) collection?: string;
}

export class ListProductsDto {
  @IsOptional() @IsString() @MaxLength(100) search?: string;

  @IsOptional() @IsBoolean() activeOnly?: boolean;

  /** Only this collection (case-insensitive). */
  @IsOptional() @IsString() @MaxLength(80) collection?: string;

  /** Up to 500, so a till can hold a whole shop's catalogue in a few pages. */
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(500) limit?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
}

/** One size/colour of a style: its label, and optionally its own barcode, price and opening stock. */
export class VariantDto {
  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value)) @IsString() @MinLength(1) @MaxLength(80) label!: string;

  @IsOptional() @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value)) @IsString() @MaxLength(64) sku?: string;

  /** Defaults to the style's price. */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) unitPrice?: number;

  /** Counted now; recorded in the stock ledger as opening stock. */
  @IsOptional() @IsInt() @Min(0) @Max(1_000_000) openingStock?: number;
}

/** Add sizes/colours to a style in one go (e.g. S, M, L × Black, White). */
export class CreateVariantsDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(100) @ValidateNested({ each: true }) @Type(() => VariantDto)
  variants!: VariantDto[];
}

/**
 * One sheet row as text, exactly as the shop typed it. Checked row by row in
 * the service (products.import.ts) so one bad cell fails only its row. The
 * limits here only stop absurd payloads.
 */
export class ImportRowDto {
  /** The sheet's row number, echoed back in the report. */
  @IsInt() @Min(1) @Max(1_000_000) row!: number;
  @IsOptional() @IsString() @MaxLength(1000) name?: string;
  @IsOptional() @IsString() @MaxLength(1000) nameAr?: string;
  @IsOptional() @IsString() @MaxLength(1000) sku?: string;
  @IsOptional() @IsString() @MaxLength(1000) price?: string;
  @IsOptional() @IsString() @MaxLength(1000) cost?: string;
  @IsOptional() @IsString() @MaxLength(1000) size?: string;
  @IsOptional() @IsString() @MaxLength(1000) colour?: string;
  @IsOptional() @IsString() @MaxLength(1000) collection?: string;
  @IsOptional() @IsString() @MaxLength(1000) stock?: string;
  /** A photo link (stored) or a file name (the web uploads that photo after). */
  @IsOptional() @IsString() @MaxLength(2000) image?: string;
}

export class ImportProductsDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => ImportRowDto)
  rows!: ImportRowDto[];
}

/** Product photo upload: the same types and size the bucket allows. */
export const IMAGE_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/avif'] as const;
export const IMAGE_MAX_BYTES = 5 * 1024 * 1024;

export class ImageUploadUrlDto {
  @IsIn(IMAGE_CONTENT_TYPES as unknown as string[], { message: 'The photo must be PNG, JPEG, WebP or AVIF.' })
  contentType!: (typeof IMAGE_CONTENT_TYPES)[number];
  @IsInt() @Min(1) @Max(IMAGE_MAX_BYTES, { message: 'The photo must be 5 MB or smaller.' })
  fileSizeBytes!: number;
}

export class ImageCompleteDto {
  @IsString() @MaxLength(300) storagePath!: string;
}
