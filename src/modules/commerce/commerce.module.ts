import { NotificationsModule } from '../notifications/notifications.module';
import { Module } from '@nestjs/common';
import { SupabaseModule } from '../../supabase/supabase.module';
import { CommerceController } from './commerce.controller';
import { CommerceService } from './commerce.service';

@Module({ imports: [SupabaseModule, NotificationsModule], controllers: [CommerceController], providers: [CommerceService], exports: [CommerceService] })
export class CommerceModule {}
