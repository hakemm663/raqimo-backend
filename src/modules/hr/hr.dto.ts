import { IsDateString, IsEnum, IsIn, IsLatitude, IsLongitude, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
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
  /** Owner/admin only: record leave for this employee (approved immediately). */
  @IsOptional() @IsUUID() userId?: string;
}
export class DecideLeaveDto {
  @IsIn(['approved', 'rejected']) decision!: 'approved' | 'rejected';
}
export class ListLeaveDto extends ListQueryDto {
  @IsOptional() @IsIn(['pending', 'approved', 'rejected', 'cancelled']) status?: 'pending' | 'approved' | 'rejected' | 'cancelled';
  @IsOptional() @IsIn(['me']) who?: 'me';
}
