import { PushFlushInterceptor } from './push-flush.interceptor';
import { Module } from '@nestjs/common';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';

@Module({
  controllers: [NotificationsController],
  providers: [NotificationsService, PushFlushInterceptor],
  exports: [NotificationsService, PushFlushInterceptor],
})
export class NotificationsModule {}
