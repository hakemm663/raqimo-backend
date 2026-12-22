import { NotificationsModule } from '../notifications/notifications.module';
import { Module } from '@nestjs/common';
import { SupabaseModule } from '../../supabase/supabase.module';
import { InvoicesModule } from '../invoices/invoices.module';
import { LifecycleModule } from '../lifecycle/lifecycle.module';
import { CrmController } from './crm.controller';
import { CrmService } from './crm.service';

@Module({
  imports: [SupabaseModule, NotificationsModule, InvoicesModule, LifecycleModule],
  controllers: [CrmController],
  providers: [CrmService],
  exports: [CrmService],
})
export class CrmModule {}
