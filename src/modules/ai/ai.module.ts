import { Module } from '@nestjs/common';
import { AiController } from './ai.controller';
import { AiService } from './ai.service';
import { InsightsService } from './insights/insights.service';
import { ReportsModule } from '../reports/reports.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [ReportsModule, NotificationsModule],
  controllers: [AiController],
  providers: [AiService, InsightsService],
  exports: [InsightsService],
})
export class AiModule {}
