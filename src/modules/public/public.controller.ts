import { Controller, Get, NotFoundException, Param } from '@nestjs/common';
import { Public } from '../../common/decorators/public.decorator';
import { SupabaseService } from '../../supabase/supabase.service';

/**
 * Unauthenticated invoice view, for the link a business shares on WhatsApp.
 * Keyed on a 36-character random token and served by a Postgres function that
 * returns only customer-facing fields.
 */
@Controller('public')
export class PublicController {
  constructor(private readonly supabase: SupabaseService) {}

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
