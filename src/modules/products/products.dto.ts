import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsDateString, IsIn, IsUrl, IsUUID, IsEnum, IsNumber, IsOptional, IsString, IsInt, Max, MaxLength, Min, MinLength,
  ValidateNested,
} from 'class-validator';
import { IMAGE_CONTENT_TYPES, IMAGE_MAX_BYTES, UNITS } from './products.constants';

export { IMAGE_CONTENT_TYPES, IMAGE_MAX_BYTES, UNITS };

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

export const CURRENCIES = ['EGP', 'USD', 'SAR', 'AED', 'EUR'] as const;

export class CreateProductDto {
  @IsString() @MaxLength(200) name!: string;

  @IsOptional() @IsString() @MaxLength(200) nameAr?: string;

  /** What the customer gets — Raqimo AI sells from this text. */
  @IsOptional() @IsString() @MaxLength(4000) description?: string;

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

  /** Keep stock in batches with expiry dates (pharmacy). Sales take the earliest expiry first. */
  @IsOptional() @IsBoolean() trackBatches?: boolean;

  /** Prescription-only medicine: the till asks the cashier to confirm the prescription. */
  @IsOptional() @IsBoolean() rxOnly?: boolean;

  /** A photo link (http/https). Upload a photo with /products/:id/image instead to store it with us. */
  @IsOptional() @Transform(trim) @IsUrl({ protocols: ['http', 'https'], require_protocol: true }) @MaxLength(1000) imageUrl?: string;
}

export class UpdateProductDto {
  @IsOptional() @IsString() @MaxLength(200) name?: string;

  @IsOptional() @IsString() @MaxLength(200) nameAr?: string;

  /** What the customer gets — Raqimo AI sells from this text. */
  @IsOptional() @IsString() @MaxLength(4000) description?: string;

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

  @IsOptional() @IsBoolean() trackBatches?: boolean;

  @IsOptional() @IsBoolean() rxOnly?: boolean;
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
  /** Pharmacy: batch number and expiry date of the stock on this row; "yes" if prescription-only. */
  @IsOptional() @IsString() @MaxLength(1000) batch?: string;
  @IsOptional() @IsString() @MaxLength(1000) expiry?: string;
  @IsOptional() @IsString() @MaxLength(1000) rx?: string;
  /** VAT % for this item ("0" for an exempt medicine); blank → the business rate. */
  @IsOptional() @IsString() @MaxLength(1000) vat?: string;
  /** Sold per: one of UNITS in English or Arabic; blank or unknown → piece. */
  @IsOptional() @IsString() @MaxLength(1000) unit?: string;
  /** A photo link (stored) or a file name (the web uploads that photo after). */
  @IsOptional() @IsString() @MaxLength(2000) image?: string;
}

export class ImportProductsDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @ValidateNested({ each: true }) @Type(() => ImportRowDto)
  rows!: ImportRowDto[];
}

/** Product photo upload: the same types and size the bucket allows. */

export class ImageUploadUrlDto {
  @IsIn(IMAGE_CONTENT_TYPES as unknown as string[], { message: 'The photo must be PNG, JPEG, WebP or AVIF.' })
  contentType!: (typeof IMAGE_CONTENT_TYPES)[number];
  @IsInt() @Min(1) @Max(IMAGE_MAX_BYTES, { message: 'The photo must be 5 MB or smaller.' })
  fileSizeBytes!: number;
}

/** A photo that lives on another website: copied into Raqimo's storage, then shown from there. */
export class ImageFromLinkDto {
  @IsUrl({ protocols: ['https', 'http'], require_protocol: true }) @MaxLength(1000) url!: string;
}

export class ImageCompleteDto {
  @IsString() @MaxLength(300) storagePath!: string;
}

/** One delivery of a product: how many, when it expires, and its batch number. */
export class BatchItemDto {
  @IsUUID() productId!: string;
  @IsNumber({ maxDecimalPlaces: 3 }) @Min(0.001) @Max(1_000_000) qty!: number;
  /** YYYY-MM-DD. */
  @IsDateString({ strict: true }) expiry!: string;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(60) batchNo?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) cost?: number;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(200) note?: string;
}

export class ReceiveBatchesDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => BatchItemDto)
  items!: BatchItemDto[];
}

export class WriteOffBatchDto {
  /** Defaults to everything left in the batch. */
  @IsOptional() @IsNumber({ maxDecimalPlaces: 3 }) @Min(0.001) qty?: number;
  @IsOptional() @Transform(trim) @IsString() @MaxLength(200) note?: string;
}

export class ListBatchesDto {
  @IsOptional() @IsUUID() productId?: string;
  /** Only batches expiring within this many days (expired ones included). Default: all with stock. */
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(3650) within?: number;
}
