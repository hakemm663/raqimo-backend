import { Module } from '@nestjs/common';
import { EmailModule } from '../../email/email.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { WorkModule } from '../work/work.module';
import { LifecycleService } from './lifecycle.service';
import { AutomationService } from './automation.service';
import { HistoryService } from './history.service';
import { LifecycleController } from './lifecycle.controller';

@Module({
  imports: [EmailModule, NotificationsModule, WorkModule],
  controllers: [LifecycleController],
  providers: [LifecycleService, AutomationService, HistoryService],
  exports: [LifecycleService, AutomationService],
})
export class LifecycleModule {}
