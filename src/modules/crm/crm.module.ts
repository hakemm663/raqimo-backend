import { Module } from '@nestjs/common';
import { SupabaseModule } from '../../supabase/supabase.module';
import { InvoicesModule } from '../invoices/invoices.module';
import { CrmController } from './crm.controller';
import { CrmService } from './crm.service';

@Module({
  imports: [SupabaseModule, InvoicesModule],
  controllers: [CrmController],
  providers: [CrmService],
})
export class CrmModule {}
