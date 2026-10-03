/**
 * Proves the single error contract every client depends on:
 *   { statusCode, code, message, requestId, path, timestamp }
 * for HttpExceptions AND unexpected errors, with internal detail never leaking.
 */
import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  HttpException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { Public } from '../../src/common/decorators/public.decorator';
import { bootTestApp, BootedApp } from '../support/test-http';

@Controller('throw')
class ThrowController {
  @Public() @Get('bad')
  bad() {
    throw new BadRequestException('Field X is invalid.');
  }

  @Public() @Get('missing')
  missing() {
    throw new NotFoundException('No such thing.');
  }

  @Public() @Get('forbidden')
  forbidden() {
    throw new ForbiddenException('Nope.');
  }

  @Public() @Get('coded')
  coded() {
    // Mirrors how the app raises machine-readable slugs the clients switch on.
    throw new HttpException({ error: 'free_plan_limit', message: 'Upgrade to add more.' }, HttpStatus.PAYMENT_REQUIRED);
  }

  @Public() @Get('boom')
  boom() {
    throw new Error('SECRET internal detail: connection string postgres://user:pw@host');
  }
}

const ENVELOPE_KEYS = ['statusCode', 'code', 'message', 'requestId', 'path', 'timestamp'];

describe('AllExceptionsFilter envelope', () => {
  let booted: BootedApp;

  beforeAll(async () => {
    booted = await bootTestApp({ controllers: [ThrowController] });
  });
  afterAll(async () => booted?.close());

  async function hit(path: string) {
    const res = await fetch(`${booted.baseUrl}/throw/${path}`);
    return { res, body: (await res.json()) as any };
  }

  it('has the full envelope shape with a populated requestId and echoes X-Request-Id', async () => {
    const { res, body } = await hit('bad');
    for (const k of ENVELOPE_KEYS) expect(body).toHaveProperty(k);
    expect(body.requestId).toBeTruthy();
    expect(res.headers.get('x-request-id')).toBe(body.requestId);
    expect(typeof body.timestamp).toBe('string');
    expect(new Date(body.timestamp).toISOString()).toBe(body.timestamp);
  });

  it('maps BadRequest → 400 / code bad_request, path preserved', async () => {
    const { res, body } = await hit('bad');
    expect(res.status).toBe(400);
    expect(body.statusCode).toBe(400);
    expect(body.code).toBe('bad_request');
    expect(body.path).toBe('/throw/bad');
  });

  it('maps NotFound → 404 / not_found', async () => {
    const { res, body } = await hit('missing');
    expect(res.status).toBe(404);
    expect(body.code).toBe('not_found');
  });

  it('maps Forbidden → 403 / forbidden', async () => {
    const { res, body } = await hit('forbidden');
    expect(res.status).toBe(403);
    expect(body.code).toBe('forbidden');
  });

  it('passes through a machine-readable code slug unchanged', async () => {
    const { res, body } = await hit('coded');
    expect(res.status).toBe(402);
    expect(body.code).toBe('free_plan_limit');
    expect(body.message).toBe('Upgrade to add more.');
  });

  it('turns an unexpected Error into a safe 500 with NO internal leak', async () => {
    const { res, body } = await hit('boom');
    expect(res.status).toBe(500);
    expect(body.statusCode).toBe(500);
    expect(body.code).toBe('internal_error');
    expect(JSON.stringify(body)).not.toMatch(/SECRET internal detail|postgres:\/\//);
  });
});
