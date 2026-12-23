import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { HrPeopleService } from './hr-people.service';
import {
  CreateDocDto, CreateHrEmployeeDto, CreatePayslipDto, DocUploadUrlDto, EmployeeFieldsDto, EmployeeQueryDto, GoalDto, GoalProgressDto,
  ListEmployeesDto, ListPayslipsDto, PayMonthDto, ReviewDto, ShiftDto, UpdateGoalDto,
} from './hr-people.dto';

const ID = new ParseUUIDPipe();

/**
 * Team & HRMS people data. Every member can call these routes; owners/admins
 * manage, everyone else sees only their own record (enforced by RLS).
 */
@ApiTags('hr')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@UseGuards(BusinessScopeGuard)
@Roles('viewer', 'sales', 'courier', 'staff')
@Controller('hr')
export class HrPeopleController {
  constructor(private readonly hr: HrPeopleService) {}

  @ApiOperation({ summary: 'Team overview for today (owner/admin)' })
  @Roles('admin') @Get('overview')
  overview(@CurrentUser() u: AuthUser, @BusinessId() b: string) { return this.hr.overview(u.accessToken, b); }

  @ApiOperation({ summary: 'Employees (owner/admin: everyone; others: their own record)' })
  @Get('employees') list(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListEmployeesDto) {
    return this.hr.listEmployees(u.accessToken, b, q);
  }
  @ApiOperation({ summary: "The caller's own employee record (null for the owner)" })
  @Get('employees/me') me(@CurrentUser() u: AuthUser, @BusinessId() b: string) { return this.hr.me(u.accessToken, u.id, b); }
  @Get('employees/:id') get(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.hr.getEmployee(u.accessToken, b, id);
  }
  @ApiOperation({ summary: 'Add an employee: creates the login, e-mails the credentials, creates the HR record' })
  @Roles('admin') @Post('employees')
  create(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateHrEmployeeDto) {
    return this.hr.createEmployee(u.accessToken, u.id, b, dto);
  }
  @Roles('admin') @Patch('employees/:id')
  update(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: EmployeeFieldsDto) {
    return this.hr.updateEmployee(u.accessToken, u.id, b, id, dto);
  }
  @ApiOperation({ summary: 'Archive: keeps the record, removes access to this business' })
  @Roles('admin') @Post('employees/:id/archive')
  archive(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) { return this.hr.archiveEmployee(u.accessToken, u.id, b, id); }
  @Roles('admin') @Post('employees/:id/restore')
  restore(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) { return this.hr.restoreEmployee(u.accessToken, u.id, b, id); }
  @ApiOperation({ summary: 'E-mail the employee a "set your password" link' })
  @Roles('admin') @Post('employees/:id/login-link')
  loginLink(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) { return this.hr.sendLoginLink(u.accessToken, u.id, b, id); }
  @ApiOperation({ summary: 'Create (or link) the employee\'s login and e-mail it; already linked → a fresh sign-in link' })
  @Roles('admin') @Post('employees/:id/invite')
  invite(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) { return this.hr.inviteLogin(u.accessToken, u.id, b, id); }

  // Shifts
  @Get('shifts') shifts(@CurrentUser() u: AuthUser, @BusinessId() b: string) { return this.hr.listShifts(u.accessToken, b); }
  @Roles('admin') @Post('shifts')
  createShift(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() d: ShiftDto) { return this.hr.createShift(u.accessToken, b, d); }
  @Roles('admin') @Put('shifts/:id')
  updateShift(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() d: ShiftDto) { return this.hr.updateShift(u.accessToken, b, id, d); }
  @Roles('admin') @Delete('shifts/:id')
  removeShift(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) { return this.hr.removeShift(u.accessToken, b, id); }

  // Documents
  @Roles('admin') @Post('documents/upload-url')
  uploadUrl(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() d: DocUploadUrlDto) { return this.hr.documentUploadUrl(u.accessToken, b, d); }
  @Get('employees/:id/documents')
  docs(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) { return this.hr.listDocuments(u.accessToken, b, id); }
  @Roles('admin') @Post('employees/:id/documents')
  addDoc(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() d: CreateDocDto) { return this.hr.createDocument(u.accessToken, b, id, d); }
  @ApiOperation({ summary: '5-minute link to open a document (owner/admin, or the employee for their own)' })
  @Get('documents/:id/url')
  docUrl(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) { return this.hr.documentUrl(u.accessToken, b, id); }
  @Roles('admin') @Delete('documents/:id')
  removeDoc(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) { return this.hr.removeDocument(u.accessToken, b, id); }

  // Goals & reviews
  @Get('goals') goals(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: EmployeeQueryDto) { return this.hr.listGoals(u.accessToken, b, q.employeeId); }
  @Roles('admin') @Post('goals')
  createGoal(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() d: GoalDto) { return this.hr.createGoal(u.accessToken, b, d); }
  @Roles('admin') @Patch('goals/:id')
  updateGoal(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() d: UpdateGoalDto) { return this.hr.updateGoal(u.accessToken, b, id, d); }
  @Roles('admin') @Delete('goals/:id')
  removeGoal(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) { return this.hr.removeGoal(u.accessToken, b, id); }
  @ApiOperation({ summary: 'Update goal progress (the employee for their own goal, or a manager)' })
  @Post('goals/:id/progress')
  progress(@CurrentUser() u: AuthUser, @Param('id', ID) id: string, @Body() d: GoalProgressDto) { return this.hr.goalProgress(u.accessToken, id, d.progress); }
  @Get('reviews') reviews(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: EmployeeQueryDto) { return this.hr.listReviews(u.accessToken, b, q.employeeId); }
  @Roles('admin') @Post('reviews')
  createReview(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() d: ReviewDto) { return this.hr.createReview(u.accessToken, b, d); }

  // Payroll
  @ApiOperation({ summary: "List an employee's payslips (employee: own only via RLS; admin: anyone)" })
  @Get('employees/:id/payslips')
  payslips(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Query() q: ListPayslipsDto) {
    return this.hr.listPayslips(u.accessToken, b, id, q);
  }

  @ApiOperation({ summary: 'Create a payslip for an employee (admin only)' })
  @Roles('admin') @Post('payslips')
  createPayslip(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() d: CreatePayslipDto) {
    return this.hr.createPayslip(u.accessToken, b, d);
  }

  @ApiOperation({ summary: "Record a month's salaries as paid. They become one expense for that month. Already paid people are left alone." })
  @Roles('admin') @Post('payroll/pay')
  payMonth(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() d: PayMonthDto) { return this.hr.payMonth(u.accessToken, u.id, b, d); }

  @ApiOperation({ summary: 'Undo a paid month: its payslips and the salary expense are removed (admin only)' })
  @Roles('admin') @Delete('payroll/:month')
  undoMonth(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('month') month: string) { return this.hr.undoMonth(u.accessToken, u.id, b, month); }

  @ApiOperation({ summary: 'Monthly payroll summary: all active employees with gross/net for the period (admin only)' })
  @Roles('admin') @Get('payroll/summary')
  payrollSummary(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query('month') month?: string) {
    return this.hr.payrollSummary(u.accessToken, b, month);
  }
}
