import {
  Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards,
} from '@nestjs/common';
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
import { ProductsService } from './products.service';
import { CreateProductDto, CreateVariantsDto, ListProductsDto, UpdateProductDto } from './products.dto';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';

@ApiTags('products')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', description: 'Target business (UUID). Required on business-scoped routes.', required: true })
@Controller('products')
@UseGuards(BusinessScopeGuard)
@Roles('viewer', 'sales', 'staff')
export class ProductsController {
  constructor(private readonly products: ProductsService) {}

  @ApiOperation({ summary: 'List products / services with optional search and active-only filter' })
  @ApiOkResponse({ description: 'Paginated list of product records' })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Get()
  list(
    @CurrentUser() user: AuthUser,
    @BusinessId() businessId: string,
    @Query() query: ListProductsDto,
  ) {
    return this.products.list(user.accessToken, businessId, query);
  }

  @ApiOperation({ summary: 'Product intelligence: best sellers, margin leaders, slow movers, and products missing a cost price' })
  @ApiOkResponse({ description: '{ totals, bestSellers, marginLeaders, slowMovers, missingCost }' })
  @ApiForbiddenResponse({ description: 'Business not in scope' })
  @Roles('viewer')
  @Get('insights')
  insights(@CurrentUser() user: AuthUser, @BusinessId() businessId: string) {
    return this.products.insights(user.accessToken, businessId);
  }

  @ApiOperation({ summary: 'Get a product by ID' })
  @ApiOkResponse({ description: 'Product record' })
  @ApiNotFoundResponse({ description: 'Product not found' })
  @Get(':id')
  findOne(
    @CurrentUser() user: AuthUser,
    @BusinessId() businessId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.products.findOne(user.accessToken, businessId, id);
  }

  @ApiOperation({ summary: 'Create a product or service (roles: owner, admin, accountant)' })
  @ApiCreatedResponse({ description: 'Newly created product record' })
  @ApiBadRequestResponse({ description: 'Validation error' })
  @ApiForbiddenResponse({ description: 'Insufficient role or business not in scope' })
  @Roles('owner', 'admin', 'accountant')
  @Post()
  create(
    @CurrentUser() user: AuthUser,
    @BusinessId() businessId: string,
    @Body() dto: CreateProductDto,
  ) {
    return this.products.create(user.accessToken, businessId, dto);
  }

  @ApiOperation({ summary: 'Update a product or service (roles: owner, admin, accountant)' })
  @ApiOkResponse({ description: 'Updated product record' })
  @ApiNotFoundResponse({ description: 'Product not found' })
  @ApiBadRequestResponse({ description: 'Validation error' })
  @ApiForbiddenResponse({ description: 'Insufficient role or business not in scope' })
  @Roles('owner', 'admin', 'accountant')
  @Patch(':id')
  update(
    @CurrentUser() user: AuthUser,
    @BusinessId() businessId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProductDto,
  ) {
    return this.products.update(user.accessToken, businessId, id, dto);
  }

  @ApiOperation({ summary: 'Delete a product (roles: owner, admin)' })
  @ApiOkResponse({ description: '{ id, deleted: true }' })
  @ApiNotFoundResponse({ description: 'Product not found' })
  @ApiForbiddenResponse({ description: 'Insufficient role or business not in scope' })
  @Roles('owner', 'admin')
  @Delete(':id')
  remove(
    @CurrentUser() user: AuthUser,
    @BusinessId() businessId: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.products.remove(user.accessToken, businessId, id);
  }

  @ApiOperation({ summary: 'Add sizes/colours to a product: each gets its own barcode, price and stock (roles: owner, admin)' })
  @ApiCreatedResponse({ description: 'All variants of the product' })
  @Roles('owner', 'admin')
  @Post(':id/variants')
  createVariants(
    @CurrentUser() user: AuthUser,
    @BusinessId() businessId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateVariantsDto,
  ) {
    return this.products.createVariants(user.accessToken, businessId, id, dto);
  }
}
