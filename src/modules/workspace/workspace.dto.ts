import { Allow, ArrayMaxSize, IsArray, IsBoolean, IsEnum, IsIn, IsInt, IsLatitude, IsLongitude, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import { ListQueryDto } from '../../common/dto/list-query.dto';
import { BUSINESS_TYPES, BusinessType, MODULES, ModuleKey } from './workspace.presets';

export class UpdateWorkspaceDto {
  /** Picking a type without modules applies that type's preset. */
  @IsOptional() @IsEnum(BUSINESS_TYPES) businessType?: BusinessType;
  @IsOptional() @IsArray() @ArrayMaxSize(MODULES.length) @IsIn(MODULES as unknown as string[], { each: true }) enabledModules?: ModuleKey[];
  /** Shop/office location for attendance check-in. */
  @IsOptional() @IsLatitude() geofenceLat?: number;
  @IsOptional() @IsLongitude() geofenceLng?: number;
  @IsOptional() @IsInt() @Min(30) @Max(5000) geofenceRadiusM?: number;
  @IsOptional() @IsBoolean() clearGeofence?: boolean;
}

export class ListEventsDto extends ListQueryDto {
  @IsOptional() @IsString() @MaxLength(40) entityType?: string;
  @IsOptional() @IsUUID() entityId?: string;
}

/** Save one workspace module collection (e.g. "leads", "tasks", "employees"). */
export class SaveCollectionDto {
  /** Any JSON value (array or object) — validated for size in the database. */
  @Allow() data!: unknown;
  /** The version you loaded; 0 when the collection is new. */
  @IsInt() @Min(0) expectedVersion!: number;
}
