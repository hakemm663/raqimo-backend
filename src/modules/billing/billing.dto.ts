import { IsIn, IsString } from 'class-validator';

export class StartCheckoutDto {
  @IsString() @IsIn(['starter', 'pro', 'business']) plan!: 'starter' | 'pro' | 'business';
}
