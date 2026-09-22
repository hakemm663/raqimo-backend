import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiOkResponse, ApiOperation, ApiTags, ApiTooManyRequestsResponse } from '@nestjs/swagger';
import type { Request } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { SupportService } from './support.service';
import {
  AccountDeletionConfirmDto,
  AccountDeletionRequestDto,
  ContactDto,
} from './support.dto';

/** Client IP, honouring the proxy chain (Vercel → this backend). */
function clientIp(req: Request): string | null {
  const fwd = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim();
  return fwd || req.ip || null;
}

@ApiTags('support')
@Controller()
export class SupportController {
  constructor(private readonly support: SupportService) {}

  @ApiOperation({ summary: 'Contact form — stores the message, emails support, and auto-replies to the sender' })
  @ApiOkResponse({ description: '{ ok: true }' })
  @ApiTooManyRequestsResponse({ description: 'Per-IP / per-email rate limit tripped' })
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @Post('contact')
  contact(@Body() dto: ContactDto, @Req() req: Request) {
    return this.support.contact(dto, clientIp(req), (req.headers['user-agent'] as string) ?? null);
  }

  @ApiOperation({ summary: 'Start a web-initiated account deletion — emails a 6-digit confirmation code (no enumeration)' })
  @ApiOkResponse({ description: 'Generic acknowledgement whether or not the account exists' })
  @ApiTooManyRequestsResponse({ description: 'Rate limit tripped' })
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @HttpCode(200)
  @Post('account-deletion/request')
  requestDeletion(@Body() dto: AccountDeletionRequestDto, @Req() req: Request) {
    return this.support.requestAccountDeletion(dto, clientIp(req), (req.headers['user-agent'] as string) ?? null);
  }

  @ApiOperation({ summary: 'Confirm a web-initiated account deletion with the emailed code — runs the deletion' })
  @ApiOkResponse({ description: '{ deleted: boolean }' })
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(200)
  @Post('account-deletion/confirm')
  confirmDeletion(@Body() dto: AccountDeletionConfirmDto) {
    return this.support.confirmAccountDeletion(dto);
  }
}
