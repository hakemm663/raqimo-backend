import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';

import { SupabaseModule } from './supabase/supabase.module';
import { EmailModule } from './email/email.module';
import { SupabaseAuthGuard } from './common/guards/supabase-auth.guard';

import { HealthModule } from './modules/health/health.module';
import { ProductsModule } from './modules/products/products.module';
import { EtaModule } from './modules/eta/eta.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { BusinessesModule } from './modules/businesses/businesses.module';
import { CustomersModule } from './modules/customers/customers.module';
import { InvoicesModule } from './modules/invoices/invoices.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { ReportsModule } from './modules/reports/reports.module';
import { AiModule } from './modules/ai/ai.module';
import { BillingModule } from './modules/billing/billing.module';
import { PublicModule } from './modules/public/public.module';
import { TeamModule } from './modules/team/team.module';
import { MeModule } from './modules/me/me.module';
import { JobsModule } from './modules/jobs/jobs.module';
import { SupportModule } from './modules/support/support.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 120 }]),
    SupabaseModule,
    EmailModule,
    HealthModule,
    BusinessesModule,
    ProductsModule,
    EtaModule,
    NotificationsModule,
    CustomersModule,
    InvoicesModule,
    PaymentsModule,
    ReportsModule,
    AiModule,
    BillingModule,
    PublicModule,
    TeamModule,
    MeModule,
    JobsModule,
    SupportModule,
  ],
  providers: [
    // Order matters: rate limit first, then authenticate.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: SupabaseAuthGuard },
  ],
})
export class AppModule {}
