import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { CouponsService } from './coupons.service';
import { CreateCouponDto, UpdateCouponDto, ValidateCouponDto } from './dto/coupon.dto';

@Controller('coupons')
export class CouponsController {
  constructor(private readonly couponsService: CouponsService) {}

  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('validate')
  validate(@Body() dto: ValidateCouponDto) {
    return this.couponsService.validatePublic(dto);
  }
}

@Controller('admin/coupons')
@Roles(Role.ADMIN, Role.STAFF)
export class AdminCouponsController {
  constructor(private readonly couponsService: CouponsService) {}

  @Get()
  list(@Query() query: Record<string, string | undefined>) {
    return this.couponsService.listAdmin(query);
  }

  @Post()
  create(@Body() dto: CreateCouponDto, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.couponsService.create(dto, actorId, req);
  }

  @Patch(':id')
  update(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateCouponDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.couponsService.update(id, dto, actorId, req);
  }

  @Delete(':id')
  remove(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.couponsService.remove(id, actorId, req);
  }
}
