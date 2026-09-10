import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ReportsService } from './reports.service';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';

@ApiTags('reports')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID). Required on business-scoped routes.', required: true })
@Controller('reports')
@UseGuards(BusinessScopeGuard)
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @ApiOperation({ summary: 'Business summary KPIs (revenue, expenses, net profit, collection rate) for the period' })
  @ApiOkResponse({ description: 'Aggregated KPI figures from Postgres' })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Get('summary') summary(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                          @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.summary(u.accessToken, b, ReportsService.defaultPeriod(from, to));
  }

  @ApiOperation({ summary: 'Daily or monthly revenue/expense trend series for charting' })
  @ApiOkResponse({ description: 'Array of { day, income, expense } rows from Postgres' })
  @Get('series') series(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                        @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.series(u.accessToken, b, ReportsService.defaultPeriod(from, to));
  }

  @ApiOperation({ summary: 'Top 5 customers by revenue in the period' })
  @ApiOkResponse({ description: 'Array of { customer_id, name, total } rows' })
  @Get('top-customers') top(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                            @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.topCustomers(u.accessToken, b, ReportsService.defaultPeriod(from, to));
  }

  @ApiOperation({ summary: 'Expenses grouped by category for the period' })
  @ApiOkResponse({ description: 'Array of { category, total } rows' })
  @Get('expenses-by-category') byCat(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                                     @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.expensesByCategory(u.accessToken, b, ReportsService.defaultPeriod(from, to));
  }

  @ApiOperation({ summary: 'Receivables aging report: overdue buckets (0-30 / 31-60 / 61-90 / 90+ days)' })
  @ApiOkResponse({ description: 'Array of aging buckets with totals' })
  @Get('receivables-aging') aging(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.reports.receivablesAging(u.accessToken, b);
  }

  @ApiOperation({ summary: 'Cash-flow summary: money in vs money out for the period' })
  @ApiOkResponse({ description: 'Cash flow figures from Postgres' })
  @Get('cash-flow') cashFlow(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                             @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.cashFlow(u.accessToken, b, ReportsService.defaultPeriod(from, to));
  }

  @ApiOperation({ summary: 'VAT summary: output tax (sales), input tax (expenses) and net for the period' })
  @ApiOkResponse({ description: 'VAT figures from Postgres' })
  @Get('vat-summary') vatSummary(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                                  @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.vatSummary(u.accessToken, b, ReportsService.defaultPeriod(from, to));
  }

  @ApiOperation({ summary: 'Full dashboard summary (calls dashboard_summary RPC)' })
  @ApiOkResponse({ description: 'Dashboard summary from Postgres' })
  @Get('dashboard') dashboard(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                               @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.dashboard(u.accessToken, b, ReportsService.defaultPeriod(from, to));
  }

  @ApiOperation({ summary: 'Combined home dashboard — one call, one network round-trip for the Flutter/web home screen. Returns KPI cards with period-over-period change %, trend series, outstanding balance, and currency code.' })
  @ApiOkResponse({
    description: 'Home dashboard payload',
    schema: {
      example: {
        period: { from: '2026-08-11', to: '2026-09-10' },
        currency_code: 'EGP',
        net_profit: 12500.5, net_profit_change_pct: 8.3,
        revenue: 40000, revenue_change_pct: 5.1,
        collected: 30000, collected_change_pct: 2.0,
        expenses: 27500, expenses_change_pct: -1.2,
        outstanding: 10000, outstanding_invoice_count: 4,
        collection_rate: 75,
        trend: [{ date: '2026-09-01', income: 1200, expenses: 800 }],
      },
    },
  })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Get('home-dashboard') homeDashboard(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                                        @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.homeDashboard(u.accessToken, b, ReportsService.defaultPeriod(from, to));
  }
}
