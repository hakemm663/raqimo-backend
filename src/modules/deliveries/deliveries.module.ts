import { NotificationsModule } from '../notifications/notifications.module';
import { Module } from '@nestjs/common';
import { SupabaseModule } from '../../supabase/supabase.module';
import { DeliveriesController, PublicTrackingController } from './deliveries.controller';
import { DeliveriesService } from './deliveries.service';

@Module({ imports: [SupabaseModule, NotificationsModule], controllers: [DeliveriesController, PublicTrackingController], providers: [DeliveriesService], exports: [DeliveriesService] })
export class DeliveriesModule {}
