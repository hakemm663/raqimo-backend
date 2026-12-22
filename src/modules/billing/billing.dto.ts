import { IsIn, IsOptional, IsString, IsUUID } from 'class-validator';

export class StartCheckoutDto {
  @IsString() @IsIn(['starter', 'pro', 'business']) plan!: 'starter' | 'pro' | 'business';
}

/** POST /payments/links — exactly one of invoiceId / dealId (the deal's latest open invoice). */
export class CreatePaymentLinkDto {
  @IsOptional() @IsUUID() invoiceId?: string;
  @IsOptional() @IsUUID() dealId?: string;
}
