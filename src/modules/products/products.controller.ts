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
import { Throttle } from '@nestjs/throttler';
import { ProductsService } from './products.service';
import {
  CreateProductDto, CreateVariantsDto, ImageCompleteDto, ImageFromLinkDto, ImageUploadUrlDto, ImportProductsDto, ListBatchesDto, ListProductsDto,
  ReceiveBatchesDto, UpdateProductDto, WriteOffBatchDto,
} from './products.dto';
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

  @ApiOperation({ summary: 'Batches with stock, earliest expiry first (optionally one product, or expiring within N days)' })
  @ApiOkResponse({ description: 'Batches with their product' })
  @Get('batches')
  listBatches(@CurrentUser() user: AuthUser, @BusinessId() businessId: string, @Query() q: ListBatchesDto) {
    return this.products.listBatches(user.accessToken, businessId, q);
  }

  @ApiOperation({ summary: 'Receive stock into batches with expiry dates (roles: owner, admin, staff)' })
  @ApiCreatedResponse({ description: '[{ product_id, batch_id, qty, expiry }]' })
  @Roles('owner', 'admin', 'staff')
  @Post('batches/receive')
  receiveBatches(@CurrentUser() user: AuthUser, @BusinessId() businessId: string, @Body() dto: ReceiveBatchesDto) {
    return this.products.receiveBatches(user.accessToken, businessId, dto);
  }

  @ApiOperation({ summary: 'Write off a batch — expired, damaged or recalled (roles: owner, admin, staff)' })
  @ApiCreatedResponse({ description: '{ batch_id, written_off, left }' })
  @Roles('owner', 'admin', 'staff')
  @Post('batches/:batchId/write-off')
  writeOffBatch(
    @CurrentUser() user: AuthUser, @BusinessId() businessId: string,
    @Param('batchId', ParseUUIDPipe) batchId: string, @Body() dto: WriteOffBatchDto,
  ) {
    return this.products.writeOffBatch(user.accessToken, businessId, batchId, dto);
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

  @ApiOperation({ summary: 'Import products from a sheet (Excel/CSV rows read by the client; roles: owner, admin). Bad rows are reported, the rest go in.' })
  @ApiCreatedResponse({ description: '{ created: [{ row, id, name, label, styleId }], failed: [{ row, name, code, detail? }], warnings: [...] }' })
  @Roles('owner', 'admin')
  @Post('import')
  importRows(@CurrentUser() user: AuthUser, @BusinessId() businessId: string, @Body() dto: ImportProductsDto) {
    return this.products.importRows(user.accessToken, businessId, dto);
  }

  @ApiOperation({ summary: 'Copy a linked photo into Raqimo storage for every product that carries the link (roles: owner, admin, accountant)' })
  @ApiCreatedResponse({ description: '{ image_url, products }' })
  @ApiBadRequestResponse({ description: 'photo_not_found | photo_type | photo_big | private_host | timeout | photo_unreachable' })
  @Roles('owner', 'admin', 'accountant')
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Post('images/from-link')
  imageFromLink(@CurrentUser() user: AuthUser, @BusinessId() businessId: string, @Body() dto: ImageFromLinkDto) {
    return this.products.imageFromLink(user.accessToken, businessId, dto.url);
  }

  @ApiOperation({ summary: 'Get a signed URL to upload a product photo (roles: owner, admin, accountant)' })
  @ApiCreatedResponse({ description: '{ signedUrl, storagePath } — PUT the file, then call /image/complete' })
  @Roles('owner', 'admin', 'accountant')
  @Post(':id/image/upload-url')
  imageUploadUrl(
    @CurrentUser() user: AuthUser, @BusinessId() businessId: string,
    @Param('id', ParseUUIDPipe) id: string, @Body() dto: ImageUploadUrlDto,
  ) {
    return this.products.imageUploadUrl(user.accessToken, businessId, id, dto);
  }

  @ApiOperation({ summary: 'Show an uploaded photo on the product (and its style if it has none)' })
  @ApiCreatedResponse({ description: 'Updated product record' })
  @Roles('owner', 'admin', 'accountant')
  @Post(':id/image/complete')
  imageComplete(
    @CurrentUser() user: AuthUser, @BusinessId() businessId: string,
    @Param('id', ParseUUIDPipe) id: string, @Body() dto: ImageCompleteDto,
  ) {
    return this.products.imageComplete(user.accessToken, businessId, id, dto);
  }

  @ApiOperation({ summary: "Remove a product's photo" })
  @ApiOkResponse({ description: 'Updated product record' })
  @Roles('owner', 'admin', 'accountant')
  @Delete(':id/image')
  removeImage(@CurrentUser() user: AuthUser, @BusinessId() businessId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.products.removeImage(user.accessToken, businessId, id);
  }
}
