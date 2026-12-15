import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUUID, Matches, Max, Min } from 'class-validator';
import { ListQueryDto } from '../../common/dto/list-query.dto';

/** PUT /invoice-reminders/settings — the database checks the combination (WhatsApp needs a number + template). */
export class ReminderSettingsDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  /** Days relative to the due date: -3 = three days before, 0 = on the day, 7 = a week late. */
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(8) @IsInt({ each: true }) @Min(-30, { each: true }) @Max(90, { each: true }) offsets?: number[];
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(2) @IsIn(['email', 'whatsapp'], { each: true }) channels?: ('email' | 'whatsapp')[];
  @IsOptional() @IsIn(['ar', 'en']) language?: 'ar' | 'en';
  @IsOptional() @IsUUID() whatsappChannelId?: string | null;
  @IsOptional() @IsString() @Matches(/^[a-z0-9_]{1,200}$/) whatsappTemplate?: string | null;
  @IsOptional() @IsString() @Matches(/^[a-z]{2,3}(_[A-Z]{2})?$/) whatsappLanguage?: string;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) minBalance?: number;
}

export class ListRemindersDto extends ListQueryDto {
  @IsOptional() @IsIn(['pending', 'sent', 'failed', 'skipped']) status?: 'pending' | 'sent' | 'failed' | 'skipped';
  @IsOptional() @IsUUID() invoiceId?: string;
  @IsOptional() @IsIn(['email', 'whatsapp']) channel?: 'email' | 'whatsapp';
}
