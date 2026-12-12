import { SetMetadata } from '@nestjs/common';

/** Ladder roles (owner > admin > accountant > viewer) plus employee roles.
 *  Employee roles (sales, courier, staff) sit OUTSIDE the ladder: they pass a
 *  @Roles() check only when listed by name. */
export type LadderRole = 'owner' | 'admin' | 'accountant' | 'viewer';
export type EmployeeRole = 'sales' | 'courier' | 'staff';
export type BusinessRole = LadderRole | EmployeeRole;
export const EMPLOYEE_ROLES: readonly EmployeeRole[] = ['sales', 'courier', 'staff'];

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
