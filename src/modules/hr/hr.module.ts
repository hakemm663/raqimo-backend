import { NotificationsModule } from '../notifications/notifications.module';
import { Module } from '@nestjs/common';
import { SupabaseModule } from '../../supabase/supabase.module';
import { HrController } from './hr.controller';
import { HrService } from './hr.service';

@Module({ imports: [SupabaseModule, NotificationsModule], controllers: [HrController], providers: [HrService] })
export class HrModule {}
