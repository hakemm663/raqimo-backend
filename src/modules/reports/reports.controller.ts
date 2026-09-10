import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ReportsService } from './reports.service';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';

@Controller('reports')
@UseGuards(BusinessScopeGuard)
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get('summary') summary(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                          @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.summary(u.accessToken, b, ReportsService.defaultPeriod(from, to));
  }
  @Get('series') series(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                        @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.series(u.accessToken, b, ReportsService.defaultPeriod(from, to));
  }
  @Get('top-customers') top(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                            @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.topCustomers(u.accessToken, b, ReportsService.defaultPeriod(from, to));
  }
  @Get('expenses-by-category') byCat(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                                     @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.expensesByCategory(u.accessToken, b, ReportsService.defaultPeriod(from, to));
  }
  @Get('receivables-aging') aging(@CurrentUser() u: AuthUser, @BusinessId() b: string) {
    return this.reports.receivablesAging(u.accessToken, b);
  }

  @Get('cash-flow') cashFlow(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                             @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.cashFlow(u.accessToken, b, ReportsService.defaultPeriod(from, to));
  }

  @Get('vat-summary') vatSummary(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                                  @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.vatSummary(u.accessToken, b, ReportsService.defaultPeriod(from, to));
  }

  @Get('dashboard') dashboard(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                               @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.dashboard(u.accessToken, b, ReportsService.defaultPeriod(from, to));
  }

  /** Combined home dashboard — one call for all KPI cards + trend + outstanding. */
  @Get('home-dashboard') homeDashboard(@CurrentUser() u: AuthUser, @BusinessId() b: string,
                                        @Query('from') from?: string, @Query('to') to?: string) {
    return this.reports.homeDashboard(u.accessToken, b, ReportsService.defaultPeriod(from, to));
  }
}
