import { Roles } from '../../common/decorators/roles.decorator';
import { Body, Controller, Get, Put, Query, UseGuards } from '@nestjs/common';
import { IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import {
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiHeader,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { DecisionsService } from './decisions.service';
import { ReportsService } from './reports.service';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';

class FiscalSettingsDto {
  @IsOptional() @IsInt() @Min(1) @Max(12) fiscalYearStartMonth?: number;
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) monthlyBudget?: number;
  @IsOptional() @IsString() @MaxLength(8) currency?: string;
}

@ApiTags('reports')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID). Required on business-scoped routes.', required: true })
@Controller('reports')
@UseGuards(BusinessScopeGuard)
@Roles('viewer')
export class ReportsController {
  constructor(private readonly reports: ReportsService, private readonly decisions: DecisionsService) {}

  @ApiOperation({ summary: 'What to do next: problems the numbers prove for the period, ranked, each with the money at stake and one action. Also products with profit and the 90-day cash view.' })
  @ApiQuery({ name: 'period', required: false, enum: ['month', '30d', 'quarter', 'ytd', 'all'] })
  @ApiOkResponse({ description: '{ period, currency, decisions: [{ code, severity, amount, title, why, action, to }], products: [{ name, revenue, profit, marginPct, stock }], next90, previousCosts }' })
  @Get('decisions') decide(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query('period') period?: string) {
    return this.decisions.forPeriod(u.accessToken, b, period);
  }

  @ApiOperation({ summary: 'CFO — cash-flow forecast: expected money-in over the next N days (default 90) from installments + open invoices' })
  @ApiOkResponse({ description: '{ expected_total, from_installments, from_open_invoices, overdue_amount }' })
  @Get('cash-flow-forecast') cashFlowForecast(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query('days') days?: string) {
    return this.reports.cashFlowForecast(u.accessToken, b, days ? Math.max(1, Math.min(365, parseInt(days, 10) || 90)) : 90);
  }

  @ApiOperation({ summary: 'CFO — burn rate & runway signal (monthly revenue/expenses/net, burning flag, estimated runway)' })
  @ApiOkResponse({ description: '{ monthly_revenue, monthly_expenses, monthly_net, burning, monthly_burn, runway_months, expected_inflow_90d }' })
  @Get('burn-rate') burnRate(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.reports.burnRate(u.accessToken, b);
  }

  @ApiOperation({ summary: 'CFO — get fiscal settings (finance-year start month, monthly budget)' })
  @ApiOkResponse({ description: '{ business_id, fiscal_year_start_month, monthly_budget, currency }' })
  @Get('fiscal-settings') getFiscal(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.reports.getFiscalSettings(u.accessToken, b);
  }

  @ApiOperation({ summary: 'CFO — update fiscal settings (choose when your finance year starts, set a monthly budget)' })
  @ApiOkResponse({ description: 'Updated fiscal settings row' })
  @Put('fiscal-settings') setFiscal(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: FiscalSettingsDto) {
    return this.reports.setFiscalSettings(u.accessToken, b, dto);
  }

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

  @ApiOperation({ summary: 'Best-selling products/services by revenue in the period (non-void, issued invoices)' })
  @ApiOkResponse({ description: 'Array of { product_id, name, quantity, revenue, invoice_count }' })
  @Get('top-products') topProducts(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                                   @Query('from') from?: string, @Query('to') to?: string, @Query('period') period?: string) {
    return this.reports.topProducts(u.accessToken, b, ReportsService.defaultPeriod(from, to, period), 10);
  }

  @ApiOperation({ summary: 'How fast customers pay: average/median days from issue to full payment for invoices paid in the period' })
  @ApiOkResponse({ description: '{ paid_invoice_count, avg_days, median_days, on_time_count }' })
  @Get('collection-speed') collectionSpeed(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                                           @Query('from') from?: string, @Query('to') to?: string, @Query('period') period?: string) {
    return this.reports.collectionSpeed(u.accessToken, b, ReportsService.defaultPeriod(from, to, period));
  }

  @ApiOperation({ summary: 'Best customers by amount invoiced in the period (issued invoices, business currency)' })
  @ApiOkResponse({ description: 'Array of { customer_id, name, invoiced, outstanding, oldest_overdue_days }' })
  @Get('top-customers') top(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                            @Query('from') from?: string, @Query('to') to?: string,
                            @Query('period') period?: string, @Query('limit') limit?: string) {
    const n = Math.max(1, Math.min(20, parseInt(limit ?? '5', 10) || 5));
    return this.reports.topCustomers(u.accessToken, b, ReportsService.defaultPeriod(from, to, period), n);
  }

  @ApiOperation({ summary: 'Expenses grouped by category for the period' })
  @ApiOkResponse({ description: 'Array of { category, amount, share } rows (business currency)' })
  @Get('expenses-by-category') byCat(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                                     @Query('from') from?: string, @Query('to') to?: string, @Query('period') period?: string) {
    return this.reports.expensesByCategory(u.accessToken, b, ReportsService.defaultPeriod(from, to, period));
  }

  @ApiOperation({ summary: 'Receivables aging report: overdue buckets (0-30 / 31-60 / 61-90 / 90+ days)' })
  @ApiOkResponse({ description: 'Array of aging buckets with totals' })
  @Get('receivables-aging') aging(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.reports.receivablesAging(u.accessToken, b);
  }

  @ApiOperation({ summary: 'Who owes the most right now: customers ranked by open balance, with the oldest overdue days (top_debtors RPC, RLS-scoped)' })
  @ApiQuery({ name: 'limit', required: false, description: '1-20, default 5' })
  @ApiOkResponse({ description: 'Array of { customer_id, name, outstanding, oldest_overdue_days, overdue_count }' })
  @Get('top-debtors') topDebtors(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query('limit') limit?: string) {
    return this.reports.topDebtors(u.accessToken, b, Math.max(1, Math.min(20, parseInt(limit ?? '', 10) || 5)));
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

  @ApiOperation({ summary: 'Profit & Loss statement for the period (business currency only). Sections: revenue (gross/discounts/net/VAT collected), expenses by category, operating_profit.' })
  @ApiOkResponse({ description: '{ period, currency, revenue: { gross, discounts, net, vat_collected, invoice_count }, expenses: { total, by_category }, operating_profit }' })
  @Get('profit-loss') profitLoss(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                                  @Query('from') from?: string, @Query('to') to?: string,
                                  @Query('period') period?: string) {
    return this.reports.profitLoss(u.accessToken, b, ReportsService.defaultPeriod(from, to, period));
  }

  @ApiOperation({ summary: 'ETA e-invoice readiness: checks tax-profile fields and recent invoice stats' })
  @ApiOkResponse({ description: '{ ready, missing_fields, invoice_stats: { total, with_vat, with_buyer_tax, currency_egp } }' })
  @Get('eta-readiness') etaReadiness(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.reports.etaReadiness(u.accessToken, b);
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

  @ApiOperation({
    summary: 'Home analytics (v2) — THE single source of truth for the Home screen. One call: KPIs (revenue/collected/expenses/net_profit) with real signed period-over-period change (null when no prior basis), point-in-time outstanding, collection rate, currency, and a trend series. Computed entirely in Postgres, no client math, no row cap.',
  })
  @ApiQuery({ name: 'period', required: false, enum: ['today', 'month', '30d', 'quarter', 'ytd', 'all'], description: 'Preset window (default: month; today compares with the same weekday last week). Both clients share the default.' })
  @ApiQuery({ name: 'from', required: false, description: 'Custom range start (YYYY-MM-DD); overrides period when paired with `to`.' })
  @ApiQuery({ name: 'to', required: false, description: 'Custom range end (YYYY-MM-DD).' })
  @ApiOkResponse({
    description: 'Authoritative Home payload',
    schema: {
      example: {
        period: { kind: 'month', from: '2026-09-01', to: '2026-09-28', granularity: 'day' },
        currency_code: 'EGP',
        revenue: 40000, revenue_change_pct: 5.1,
        collected: 30000, collected_change_pct: 2.0,
        expenses: 27500, expenses_change_pct: -1.2,
        net_profit: 2500, net_profit_change_pct: null,
        collection_rate: 75,
        outstanding: 10000, outstanding_invoice_count: 4,
        trend: [{ date: '2026-09-01', income: 1200, expenses: 800 }],
      },
    },
  })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Get('home') home(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                    @Query('period') period?: string,
                    @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.home(u.accessToken, b, ReportsService.resolveHomePeriod(period, from, to));
  }
}
