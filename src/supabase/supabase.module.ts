import { Global, Module } from '@nestjs/common';
import { SupabaseService } from './supabase.service';
import { AuditService } from '../common/audit/audit.service';

@Global()
@Module({ providers: [SupabaseService, AuditService], exports: [SupabaseService, AuditService] })
export class SupabaseModule {}
