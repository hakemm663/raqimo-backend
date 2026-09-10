import {
  Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards,
} from '@nestjs/common';
import { ProductsService } from './products.service';
import { CreateProductDto, ListProductsDto, UpdateProductDto } from './products.dto';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';

@Controller('products')
@UseGuards(BusinessScopeGuard)
export class ProductsController {
  constructor(private readonly products: ProductsService) {}

  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @BusinessId() businessId: string,
    @Query() query: ListProductsDto,
  ) {
    return this.products.list(user.accessToken, businessId, query);
  }

  @Get(':id')
  findOne(
    @CurrentUser() user: AuthUser,
    @BusinessId() businessId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.products.findOne(user.accessToken, businessId, id);
  }

  @Post()
  @Roles('owner', 'admin', 'accountant')
  create(
    @CurrentUser() user: AuthUser,
    @BusinessId() businessId: string,
    @Body() dto: CreateProductDto,
  ) {
    return this.products.create(user.accessToken, businessId, dto);
  }

  @Patch(':id')
  @Roles('owner', 'admin', 'accountant')
  update(
    @CurrentUser() user: AuthUser,
    @BusinessId() businessId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProductDto,
  ) {
    return this.products.update(user.accessToken, businessId, id, dto);
  }

  @Delete(':id')
  @Roles('owner', 'admin')
  remove(
    @CurrentUser() user: AuthUser,
    @BusinessId() businessId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.products.remove(user.accessToken, businessId, id);
  }
}
