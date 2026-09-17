import { IsEmail, IsEnum, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
export const CURRENCIES = ['EGP', 'USD', 'SAR', 'AED', 'EUR'] as const;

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
}
export class UpdateBusinessDto extends CreateBusinessDto {
  @IsOptional() @IsString() @MaxLength(160) declare name: string;
}
