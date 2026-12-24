import { Module } from '@nestjs/common';
import { AdminReviewsController, CustomerReviewsController, ProductReviewsController } from './reviews.controller';
import { ReviewsService } from './reviews.service';

@Module({
  controllers: [ProductReviewsController, CustomerReviewsController, AdminReviewsController],
  providers: [ReviewsService],
})
export class ReviewsModule {}
