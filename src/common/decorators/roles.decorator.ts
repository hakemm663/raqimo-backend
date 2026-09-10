import { SetMetadata } from '@nestjs/common';

export type BusinessRole = 'owner' | 'admin' | 'accountant' | 'viewer';

export const ROLES_KEY = 'requiredRoles';

/**
 * Restrict a route to members with at least one of the given roles.
 * Must be used on routes protected by BusinessScopeGuard (i.e. routes that
 * resolve a businessId first).
 *
 * @example
 * @Roles('owner', 'admin')
 * @Delete(':id')
 * remove(...) {}
 */
export const Roles = (...roles: BusinessRole[]) => SetMetadata(ROLES_KEY, roles);
