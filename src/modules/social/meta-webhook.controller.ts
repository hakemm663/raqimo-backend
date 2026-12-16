import { Body, Controller, ForbiddenException, Get, Headers, HttpCode, Post, Query, Req, Res } from '@nestjs/common';
import type { RawBodyRequest } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { Public } from '../../common/decorators/public.decorator';
import { metaConfig, validSignature } from './meta';
import { SocialService } from './social.service';
import { MetaConnectService } from './meta-connect.service';

/** Meta webhooks (signature-verified) and the OAuth return URL. No user JWT. */
@ApiExcludeController()
@Controller()
export class MetaWebhookController {
  constructor(private readonly social: SocialService, private readonly meta: MetaConnectService) {}

  /** Meta's subscription handshake. */
  @Public() @SkipThrottle()
  @Get('webhooks/meta')
  verify(@Query('hub.mode') mode: string, @Query('hub.verify_token') token: string, @Query('hub.challenge') challenge: string, @Res() res: Response) {
    const expected = metaConfig().verifyToken;
    const ok = mode === 'subscribe' && !!expected && !!token && token.length === expected.length && timingSafeEqual(Buffer.from(token), Buffer.from(expected));
    if (!ok) throw new ForbiddenException('Verification failed.');
    res.status(200).type('text/plain').send(String(challenge ?? ''));
  }

  /** Every event is signed with the app secret over the raw body. */
  @Public() @SkipThrottle()
  @Post('webhooks/meta')
  @HttpCode(200)
  async receive(@Req() req: RawBodyRequest<Request>, @Headers('x-hub-signature-256') sig: string, @Body() body: unknown) {
    if (!validSignature(req.rawBody, sig, metaConfig().appSecret)) throw new ForbiddenException('Bad signature.');
    return this.social.ingest(body);
  }

  @Public()
  @Get('social/meta/callback')
  async callback(@Query('code') code: string, @Query('state') state: string, @Query('error') error: string, @Res() res: Response) {
    res.redirect(302, await this.meta.callback(code, state, error));
  }
}
