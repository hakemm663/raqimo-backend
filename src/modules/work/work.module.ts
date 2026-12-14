import { NotificationsModule } from '../notifications/notifications.module';
import { Module } from '@nestjs/common';
import { SupabaseModule } from '../../supabase/supabase.module';
import { WorkController } from './work.controller';
import { WorkService } from './work.service';

@Module({ imports: [SupabaseModule, NotificationsModule], controllers: [WorkController], providers: [WorkService], exports: [WorkService] })
export class WorkModule {}
