import { SetMetadata } from '@nestjs/common';

/** Ladder roles (owner > admin > accountant > viewer) plus employee roles.
 *  Employee roles (sales, courier, staff, cashier) sit OUTSIDE the ladder: they
 *  pass a @Roles() check only when listed by name. A cashier is staff that the
 *  apps keep on the register: it passes wherever 'staff' is listed (the
 *  database's has_business_role does the same). */
export type LadderRole = 'owner' | 'admin' | 'accountant' | 'viewer';
export type EmployeeRole = 'sales' | 'courier' | 'staff' | 'cashier';
export type BusinessRole = LadderRole | EmployeeRole;
export const EMPLOYEE_ROLES: readonly EmployeeRole[] = ['sales', 'courier', 'staff', 'cashier'];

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
