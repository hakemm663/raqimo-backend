import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { CustomersService } from './customers.service';
import { CreateCustomerDto, ListCustomersDto, UpdateCustomerDto } from './customers.dto';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';

@Controller('customers')
@UseGuards(BusinessScopeGuard)
export class CustomersController {
  constructor(private readonly customers: CustomersService) {}

  @Get() list(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListCustomersDto) {
    return this.customers.list(u.accessToken, b, q);
  }
  @Post() create(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: CreateCustomerDto) {
    return this.customers.create(u.accessToken, b, dto);
  }
  @Get(':id') findOne(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.customers.findOne(u.accessToken, b, id);
  }
  @Get(':id/statement') statement(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.customers.statement(u.accessToken, b, id);
  }
  @Patch(':id') update(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCustomerDto) {
    return this.customers.update(u.accessToken, b, id, dto);
  }
  @Delete(':id') remove(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.customers.remove(u.accessToken, b, id);
  }
}
