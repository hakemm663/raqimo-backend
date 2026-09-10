import { Type } from 'class-transformer';
import { IsEmail, IsEnum, IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
export const CURRENCIES = ['EGP', 'USD', 'SAR', 'AED', 'EUR'] as const;

export class CreateCustomerDto {
  @IsString() @MaxLength(160) name!: string;
  @IsOptional() @IsString() @MaxLength(160) nameAr?: string;
  @IsOptional() @IsString() @MaxLength(40) phone?: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() @MaxLength(160) company?: string;
  @IsOptional() @IsString() @MaxLength(400) address?: string;
  @IsOptional() @IsString() @MaxLength(60) taxNumber?: string;
  @IsOptional() @IsEnum(CURRENCIES) currency?: (typeof CURRENCIES)[number];
  @IsOptional() @IsString() @MaxLength(1000) notes?: string;
  /** Optional. Left out, the API assigns the next CUST-0000 for this business. */
  @IsOptional() @IsString() @MaxLength(40) code?: string;
}
export class UpdateCustomerDto extends CreateCustomerDto {
  @IsOptional() @IsString() @MaxLength(160) declare name: string;
}
export class ListCustomersDto {
  @IsOptional() @IsString() @MaxLength(120) search?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(0) offset?: number;
}
