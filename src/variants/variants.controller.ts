import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { CreateVariantDto, UpdateVariantDto } from './dto/variant.dto';
import { VariantsService } from './variants.service';

@Controller('variants')
export class VariantsController {
  constructor(private readonly variantsService: VariantsService) {}

  @Public()
  @Get('product/:productId')
  listByProduct(@Param('productId', new ParseUUIDPipe()) productId: string) {
    return this.variantsService.listByProduct(productId);
  }

  @Roles(Role.ADMIN, Role.STAFF, Role.PRODUCT_MANAGER)
  @Post()
  create(@Body() dto: CreateVariantDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.variantsService.create(dto, actorId, req);
  }

  @Roles(Role.ADMIN, Role.STAFF, Role.PRODUCT_MANAGER)
  @Patch(':id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateVariantDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.variantsService.update(id, dto, actorId, req);
  }

  @Roles(Role.ADMIN, Role.STAFF, Role.PRODUCT_MANAGER)
  @Delete(':id')
  remove(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.variantsService.remove(id, actorId, req);
  }
}
