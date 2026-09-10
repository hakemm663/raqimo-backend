import { IsEmail, IsEnum, IsUUID } from 'class-validator';

export type BusinessRole = 'admin' | 'accountant' | 'viewer';

export class InviteMemberDto {
  @IsEmail() email!: string;
  @IsEnum(['admin', 'accountant', 'viewer']) role!: BusinessRole;
}

export class ChangeRoleDto {
  @IsEnum(['admin', 'accountant', 'viewer']) role!: BusinessRole;
}

export class RemoveMemberDto {
  @IsUUID() userId!: string;
}
