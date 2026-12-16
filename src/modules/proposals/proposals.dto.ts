import { Type } from 'class-transformer';
import {
  ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsInt, IsNotEmpty, IsNumber, IsOptional,
  IsPositive, IsString, IsUUID, Max, MaxLength, Min, ValidateNested,
} from 'class-validator';

export const PROPOSAL_STATUSES = ['draft', 'sent', 'accepted', 'rejected', 'expired', 'converted'] as const;
export const CURRENCIES = ['EGP', 'USD', 'SAR', 'AED', 'EUR'] as const;

export class ProposalItemDto {
  @IsOptional() @IsUUID() productId?: string;
  @IsString() @IsNotEmpty() @MaxLength(300) description!: string;
  @IsOptional() @IsString() @MaxLength(300) descriptionAr?: string;
  @IsNumber({ maxDecimalPlaces: 3 }) @IsPositive() @Max(1_000_000) quantity!: number;
  @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(1_000_000_000) unitPrice!: number;
}

export class CreateProposalDto {
  @IsOptional() @IsUUID() customerId?: string;
  @IsOptional() @IsUUID() dealId?: string;
  @IsString() @IsNotEmpty() @MaxLength(200) title!: string;
  @IsOptional() @IsIn(CURRENCIES) currency?: (typeof CURRENCIES)[number];
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) discount?: number;
  @IsOptional() @IsString() @MaxLength(10) validUntil?: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => ProposalItemDto)
  items!: ProposalItemDto[];
}

export class UpdateProposalDto {
  @IsOptional() @IsUUID() customerId?: string;
  @IsOptional() @IsUUID() dealId?: string;
  @IsOptional() @IsString() @IsNotEmpty() @MaxLength(200) title?: string;
  @IsOptional() @IsIn(CURRENCIES) currency?: (typeof CURRENCIES)[number];
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) discount?: number;
  @IsOptional() @IsString() @MaxLength(10) validUntil?: string;
  @IsOptional() @IsString() @MaxLength(2000) notes?: string;
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(200) @ValidateNested({ each: true }) @Type(() => ProposalItemDto)
  items?: ProposalItemDto[];
}

export class ListProposalsDto {
  @IsOptional() @IsIn(PROPOSAL_STATUSES) status?: (typeof PROPOSAL_STATUSES)[number];
  @IsOptional() @IsUUID() customerId?: string;
  @IsOptional() @IsUUID() dealId?: string;
  @IsOptional() @IsString() @MaxLength(200) q?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}
