import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsEnum, IsNumber, IsOptional, IsString, IsInt, Max, MaxLength, Min, MinLength,
  ValidateNested,
} from 'class-validator';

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
}

export class ListProductsDto {
  @IsOptional() @IsString() @MaxLength(100) search?: string;

  @IsOptional() @IsBoolean() activeOnly?: boolean;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;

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
