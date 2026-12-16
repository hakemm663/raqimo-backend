import { IsEmail, IsEnum, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

/** Roles an owner/admin can give. 'owner' is never assignable. */
export const ASSIGNABLE_ROLES = ['admin', 'accountant', 'viewer', 'sales', 'courier', 'staff', 'cashier'] as const;
export type BusinessRole = (typeof ASSIGNABLE_ROLES)[number];

export class InviteMemberDto {
  @IsEmail() email!: string;
  @IsEnum(ASSIGNABLE_ROLES) role!: BusinessRole;
  @IsOptional() @IsString() @MaxLength(120) displayName?: string;
  @IsOptional() @IsString() @MaxLength(80) jobTitle?: string;
}

/** Owner creates an employee account (or adds an existing user) in one step. */
export class CreateEmployeeDto extends InviteMemberDto {
  @IsString() @MaxLength(120) declare displayName: string;
}

export class ChangeRoleDto {
  @IsEnum(ASSIGNABLE_ROLES) role!: BusinessRole;
}

export class RemoveMemberDto {
  @IsUUID() userId!: string;
}

export class UpdateMemberProfileDto {
  @IsOptional() @IsString() @MaxLength(120) displayName?: string;
  @IsOptional() @IsString() @MaxLength(80) jobTitle?: string;
}
