import { Module } from '@nestjs/common';
import { SupabaseModule } from '../../supabase/supabase.module';
import { CommerceController } from './commerce.controller';
import { CommerceService } from './commerce.service';

@Module({ imports: [SupabaseModule], controllers: [CommerceController], providers: [CommerceService] })
export class CommerceModule {}
