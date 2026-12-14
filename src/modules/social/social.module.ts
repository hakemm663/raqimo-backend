import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { SocialController } from './social.controller';
import { MetaWebhookController } from './meta-webhook.controller';
import { SocialService } from './social.service';
import { MetaConnectService } from './meta-connect.service';
import { QuickRepliesService } from './quick-replies.service';

@Module({
  imports: [NotificationsModule],
  controllers: [SocialController, MetaWebhookController],
  providers: [SocialService, MetaConnectService, QuickRepliesService],
  exports: [MetaConnectService, SocialService],
})
export class SocialModule {}
