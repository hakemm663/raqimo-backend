import { Module } from '@nestjs/common';
import { SupabaseModule } from '../../supabase/supabase.module';
import { CommerceModule } from '../commerce/commerce.module';
import { DeliveriesModule } from '../deliveries/deliveries.module';
import { HrModule } from '../hr/hr.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ReportsModule } from '../reports/reports.module';
import { DayService } from './day.service';
import { WorkspaceController, WorkspacePresetsController } from './workspace.controller';
import { WorkspaceService } from './workspace.service';

@Module({
  imports: [SupabaseModule, ReportsModule, NotificationsModule, HrModule, DeliveriesModule, CommerceModule],
  controllers: [WorkspacePresetsController, WorkspaceController],
  providers: [WorkspaceService, DayService],
})
export class WorkspaceModule {}
