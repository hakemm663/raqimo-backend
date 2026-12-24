import { PushFlushInterceptor } from './push-flush.interceptor';
import { Module } from '@nestjs/common';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { AttentionService } from './attention.service';

@Module({
  controllers: [NotificationsController],
  providers: [NotificationsService, AttentionService, PushFlushInterceptor],
  exports: [NotificationsService, AttentionService, PushFlushInterceptor],
})
export class NotificationsModule {}
