import {
  Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards,
} from '@nestjs/common';
import { InvoicesService } from './invoices.service';
import { CreateInvoiceDto, ListInvoicesDto, UpdateInvoiceDto } from './invoices.dto';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { loadEnv } from '../../config/env';

@Controller('invoices')
@UseGuards(BusinessScopeGuard)
export class InvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @BusinessId() businessId: string, @Query() query: ListInvoicesDto) {
    return this.invoices.list(user.accessToken, businessId, query);
  }

  @Get(':id')
  findOne(@CurrentUser() user: AuthUser, @BusinessId() businessId: string,
          @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.findOne(user.accessToken, businessId, id);
  }

  @Post()
  create(@CurrentUser() user: AuthUser, @BusinessId() businessId: string, @Body() dto: CreateInvoiceDto) {
    return this.invoices.create(user.accessToken, user.id, businessId, dto);
  }

  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @BusinessId() businessId: string,
         @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateInvoiceDto) {
    return this.invoices.update(user.accessToken, businessId, id, dto);
  }

  @Delete(':id')
  void(@CurrentUser() user: AuthUser, @BusinessId() businessId: string,
       @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.void(user.accessToken, user.id, businessId, id);
  }

  @Post(':id/share')
  share(@CurrentUser() user: AuthUser, @BusinessId() businessId: string,
        @Param('id', ParseUUIDPipe) id: string) {
    return this.invoices.shareLink(user.accessToken, businessId, id, loadEnv().APP_PUBLIC_URL);
  }
}
