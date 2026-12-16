import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiHeader,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { CustomersService } from './customers.service';
import { CreateCustomerDto, ListCustomersDto, UpdateCustomerDto } from './customers.dto';
import { Roles } from '../../common/decorators/roles.decorator';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';

@ApiTags('customers')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID). Required on business-scoped routes.', required: true })
@Controller('customers')
@UseGuards(BusinessScopeGuard)
@Roles('viewer', 'sales', 'staff')
export class CustomersController {
  constructor(private readonly customers: CustomersService) {}

  @ApiOperation({ summary: 'List customers with optional search and pagination' })
  @ApiOkResponse({
    description: 'Paginated list of customers',
    schema: {
      example: {
        data: [{ id: 'uuid', code: 'CUST-0001', name: 'Acme', name_ar: null, phone: null, email: null, company: null, address: null, tax_number: null, currency: 'EGP', notes: null, business_id: 'uuid' }],
        pagination: { total: 1, limit: 50, offset: 0 },
      },
    },
  })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Get() list(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListCustomersDto) {
    return this.customers.list(u.accessToken, b, q);
  }

  @ApiOperation({ summary: 'Create a new customer. Code is auto-assigned if omitted (CUST-XXXX).' })
  @ApiCreatedResponse({ description: 'Newly created customer record' })
  @ApiBadRequestResponse({ description: 'Validation error or duplicate customer code' })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  // Cashiers add walk-in customers at the till (the database lets them insert only).
  @Roles('owner', 'admin', 'accountant', 'sales', 'cashier')
  @Post() create(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateCustomerDto) {
    return this.customers.create(u.accessToken, b, dto);
  }

  @ApiOperation({ summary: 'Get a customer by ID' })
  @ApiOkResponse({ description: 'Customer record' })
  @ApiNotFoundResponse({ description: 'Customer not found' })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Get(':id') findOne(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.customers.findOne(u.accessToken, b, id);
  }

  @ApiOperation({ summary: 'Get a customer statement: invoice history and outstanding balance' })
  @ApiOkResponse({
    description: 'Customer record, invoice list, and aggregated totals',
    schema: {
      example: {
        customer: { id: 'uuid', name: 'Acme', currency: 'EGP' },
        totals: { invoiced: 5000, collected: 3000, outstanding: 2000, invoice_count: 3 },
        invoices: [],
      },
    },
  })
  @ApiNotFoundResponse({ description: 'Customer not found' })
  @Get(':id/statement') statement(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.customers.statement(u.accessToken, b, id);
  }

  @ApiOperation({ summary: 'Update customer details' })
  @ApiOkResponse({ description: 'Updated customer record' })
  @ApiNotFoundResponse({ description: 'Customer not found' })
  @ApiBadRequestResponse({ description: 'Validation error' })
  @Roles('owner', 'admin', 'accountant', 'sales')
  @Patch(':id') update(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCustomerDto) {
    return this.customers.update(u.accessToken, b, id, dto);
  }

  @ApiOperation({ summary: 'Delete a customer. Blocked if the customer has any invoices.' })
  @ApiOkResponse({ description: '{ id, deleted: true }' })
  @ApiNotFoundResponse({ description: 'Customer not found' })
  @ApiBadRequestResponse({ description: 'Customer has invoices and cannot be deleted' })
  @Roles('owner', 'admin', 'accountant')
  @Delete(':id') remove(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.customers.remove(u.accessToken, b, id);
  }
}
