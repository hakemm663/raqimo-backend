import { Controller, Get, NotFoundException, Param } from '@nestjs/common';
import { ApiNotFoundResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../../common/decorators/public.decorator';
import { SupabaseService } from '../../supabase/supabase.service';

/**
 * Unauthenticated invoice view, for the link a business shares on WhatsApp.
 * Keyed on a 36-character random token and served by a Postgres function that
 * returns only customer-facing fields.
 */
@ApiTags('public')
@Controller('public')
export class PublicController {
  constructor(private readonly supabase: SupabaseService) {}

  @ApiOperation({ summary: 'View a shared invoice by its public token — no auth required (used for WhatsApp links)' })
  @ApiOkResponse({ description: 'Customer-facing invoice fields (no internal pricing logic exposed)' })
  @ApiNotFoundResponse({ description: 'Invoice not found or token invalid' })
  @Public()
  @Get('invoices/:token')
  async invoice(@Param('token') token: string) {
    // public_share_token is stored as text (UUID format with dashes).
    // UUID: 8-4-4-4-12 hex chars separated by dashes = 36 chars total.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)) {
      throw new NotFoundException('Invoice not found.');
    }
    const { data, error } = await this.supabase.anon().rpc('public_invoice', { p_token: token });
    if (error || !data) throw new NotFoundException('Invoice not found.');
    return data;
  }
}
