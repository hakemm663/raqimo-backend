import { Module } from '@nestjs/common';
import { SupabaseModule } from '../../supabase/supabase.module';
import { DeliveriesController, PublicTrackingController } from './deliveries.controller';
import { DeliveriesService } from './deliveries.service';

@Module({ imports: [SupabaseModule], controllers: [DeliveriesController, PublicTrackingController], providers: [DeliveriesService] })
export class DeliveriesModule {}
