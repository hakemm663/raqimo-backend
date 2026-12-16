import { IsEnum, IsIn, IsInt, IsLatitude, IsLongitude, IsOptional, IsString, IsUUID, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { ListQueryDto } from '../../common/dto/list-query.dto';

export const DELIVERY_STATUSES = ['pending', 'assigned', 'picked_up', 'in_transit', 'delivered', 'failed', 'cancelled'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export class CreateDeliveryDto {
  @IsOptional() @IsUUID() orderId?: string | null;
  @IsOptional() @IsUUID() customerId?: string | null;
  @IsOptional() @IsUUID() courierUserId?: string | null;
  @IsOptional() @IsString() @MaxLength(400) address?: string;
  @IsOptional() @IsString() @MaxLength(80) city?: string;
  @IsOptional() @IsLatitude() destLat?: number;
  @IsOptional() @IsLongitude() destLng?: number;
  @IsOptional() @IsString() @MaxLength(120) recipientName?: string;
  @IsOptional() @IsString() @MaxLength(40) recipientPhone?: string;
  @IsOptional() @IsInt() @Min(0) @Max(10000) etaMinutes?: number;
}
export class UpdateDeliveryDto extends CreateDeliveryDto {
  @IsOptional() @IsIn(['pending', 'assigned', 'cancelled']) status?: 'pending' | 'assigned' | 'cancelled';
}
export class AssignCourierDto {
  @ValidateIf((_, v) => v !== null) @IsUUID() courierUserId!: string | null;
}
/** What a courier reports from the road. */
export class DeliveryProgressDto {
  @IsIn(['picked_up', 'in_transit', 'delivered', 'failed']) status!: 'picked_up' | 'in_transit' | 'delivered' | 'failed';
  @IsOptional() @IsString() @MaxLength(500) proofNote?: string;
  @IsOptional() @IsString() @MaxLength(300) failureReason?: string;
  @IsOptional() @IsLatitude() lat?: number;
  @IsOptional() @IsLongitude() lng?: number;
}
export class LocationPingDto {
  @IsLatitude() lat!: number;
  @IsLongitude() lng!: number;
  @IsOptional() @IsInt() @Min(0) @Max(10000) etaMinutes?: number;
}
/** The customer's own pin, sent from the public tracking link. */
export class CustomerPinDto {
  @IsLatitude() lat!: number;
  @IsLongitude() lng!: number;
}
export class ListDeliveriesDto extends ListQueryDto {
  @IsOptional() @IsEnum(DELIVERY_STATUSES) status?: DeliveryStatus;
  @IsOptional() @IsIn(['active', 'done', 'all']) state?: 'active' | 'done' | 'all';
  @IsOptional() @IsIn(['me']) courier?: 'me';
}
