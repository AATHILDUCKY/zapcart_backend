import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { Role } from '@prisma/client';
import { Request } from 'express';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { CreateReviewDto, ModerateReviewDto } from './dto/review.dto';
import { ReviewsService } from './reviews.service';

@Controller('products/:productId/reviews')
export class ProductReviewsController {
  constructor(private readonly reviewsService: ReviewsService) {}

  @Public()
  @Get()
  list(
    @Param('productId', new ParseUUIDPipe()) productId: string,
    @Query() query: Record<string, string | undefined>,
  ) {
    return this.reviewsService.listByProduct(productId, query);
  }

  @Get('eligibility')
  eligibility(
    @Param('productId', new ParseUUIDPipe()) productId: string,
    @CurrentUser('id') userId: string,
  ) {
    return this.reviewsService.eligibility(userId, productId);
  }

  @Post()
  create(
    @Param('productId', new ParseUUIDPipe()) productId: string,
    @CurrentUser('id') userId: string,
    @Body() dto: CreateReviewDto,
    @Req() req: Request,
  ) {
    return this.reviewsService.create(userId, productId, dto, req);
  }

  @Patch('mine')
  updateMine(
    @Param('productId', new ParseUUIDPipe()) productId: string,
    @CurrentUser('id') userId: string,
    @Body() dto: CreateReviewDto,
    @Req() req: Request,
  ) {
    return this.reviewsService.updateMine(userId, productId, dto, req);
  }

  @Delete('mine')
  removeMine(
    @Param('productId', new ParseUUIDPipe()) productId: string,
    @CurrentUser('id') userId: string,
    @Req() req: Request,
  ) {
    return this.reviewsService.removeMine(userId, productId, req);
  }
}

@Controller('reviews')
export class CustomerReviewsController {
  constructor(private readonly reviewsService: ReviewsService) {}

  /** Delivered products the signed-in customer still needs to review. */
  @Get('pending')
  pending(@CurrentUser('id') userId: string) {
    return this.reviewsService.pendingForUser(userId);
  }
}

@Controller('admin/reviews')
@Roles(Role.ADMIN, Role.STAFF)
export class AdminReviewsController {
  constructor(private readonly reviewsService: ReviewsService) {}

  @Get()
  list(@Query() query: Record<string, string | undefined>) {
    return this.reviewsService.listAdmin(query);
  }

  @Patch(':id')
  moderate(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: ModerateReviewDto,
    @CurrentUser('id') actorId: string,
    @Req() req: Request,
  ) {
    return this.reviewsService.moderate(id, dto, actorId, req);
  }

  @Delete(':id')
  remove(@Param('id', new ParseUUIDPipe()) id: string, @CurrentUser('id') actorId: string, @Req() req: Request) {
    return this.reviewsService.remove(id, actorId, req);
  }
}
