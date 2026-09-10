import { createParamDecorator, ExecutionContext } from '@nestjs/common';

/** The business id the request is scoped to, already checked for membership. */
export const BusinessId = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string => ctx.switchToHttp().getRequest().businessId,
);
