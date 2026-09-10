import { IsIn, IsString } from 'class-validator';

export class StartCheckoutDto {
  @IsString() @IsIn(['pro', 'business']) plan!: 'pro' | 'business';
}
