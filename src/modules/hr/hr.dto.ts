import { IsDateString, IsEnum, IsIn, IsLatitude, IsLongitude, IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import { ListQueryDto } from '../../common/dto/list-query.dto';

export const LEAVE_KINDS = ['annual', 'sick', 'unpaid', 'other'] as const;

export class ClockDto {
  @IsOptional() @IsLatitude() lat?: number;
  @IsOptional() @IsLongitude() lng?: number;
}
export class ListAttendanceDto extends ListQueryDto {
  @IsOptional() @IsDateString() from?: string;
  @IsOptional() @IsDateString() to?: string;
  @IsOptional() @IsUUID() userId?: string;
}
export class CreateLeaveDto {
  @IsEnum(LEAVE_KINDS) kind!: (typeof LEAVE_KINDS)[number];
  @IsDateString() startDate!: string;
  @IsDateString() endDate!: string;
  @IsOptional() @IsString() @MaxLength(500) reason?: string;
}
export class DecideLeaveDto {
  @IsIn(['approved', 'rejected']) decision!: 'approved' | 'rejected';
}
export class ListLeaveDto extends ListQueryDto {
  @IsOptional() @IsIn(['pending', 'approved', 'rejected', 'cancelled']) status?: 'pending' | 'approved' | 'rejected' | 'cancelled';
  @IsOptional() @IsIn(['me']) who?: 'me';
}

export const HR_DOC_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'] as const;
export class HrDocUploadDto {
  @IsString() @Matches(/^[A-Za-z0-9_-]{1,64}$/) employeeRef!: string;
  @IsIn(HR_DOC_TYPES as unknown as string[]) contentType!: string;
}
export class HrDocViewDto {
  @IsString() @MaxLength(300) storagePath!: string;
}
