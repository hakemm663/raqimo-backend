import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { AppThrottlerGuard } from './common/guards/app-throttler.guard';
import { RequestContextMiddleware } from './common/http/request-context.middleware';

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
import { CrmModule } from './modules/crm/crm.module';
import { WorkModule } from './modules/work/work.module';
import { CommerceModule } from './modules/commerce/commerce.module';
import { DeliveriesModule } from './modules/deliveries/deliveries.module';
import { HrModule } from './modules/hr/hr.module';
import { WorkspaceModule } from './modules/workspace/workspace.module';

import { SocialModule } from './modules/social/social.module';
import { IntegrationsModule } from './modules/integrations/integrations.module';
import { ProposalsModule } from './modules/proposals/proposals.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    // Default budget per user (or per IP when anonymous). Sensitive or costly
    // routes (AI, public links, PDFs, contact/deletion) set tighter limits.
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 300 }]),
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
    // Business OS (v2)
    WorkspaceModule,
    CrmModule,
    WorkModule,
    CommerceModule,
    DeliveriesModule,
    HrModule,
    SocialModule,
    IntegrationsModule,
    ProposalsModule,
  ],
  providers: [
    // Order matters: authenticate first (cheap, local JWT verification) so the
    // throttler can key signed-in traffic per user; anonymous traffic is keyed
    // per client IP.
    { provide: APP_GUARD, useClass: SupabaseAuthGuard },
    { provide: APP_GUARD, useClass: AppThrottlerGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestContextMiddleware).forRoutes('{*splat}');
  }
}
