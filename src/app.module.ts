import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { AdminModule } from './admin/admin.module';
import { AppController } from './app.controller';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { BrandsModule } from './brands/brands.module';
import { CartModule } from './cart/cart.module';
import { CategoriesModule } from './categories/categories.module';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { RolesGuard } from './common/guards/roles.guard';
import { CacheInterceptor } from './common/interceptors/cache.interceptor';
import { LoggingInterceptor } from './common/interceptors/logging.interceptor';
import { validateEnv } from './config/env.validation';
import { CouponsModule } from './coupons/coupons.module';
import { DeliveriesModule } from './deliveries/deliveries.module';
import { EmbeddingModule } from './embedding/embedding.module';
import { FinanceModule } from './finance/finance.module';
import { HeroModule } from './hero/hero.module';
import { InventoryModule } from './inventory/inventory.module';
import { MailModule } from './mail/mail.module';
import { NotificationsModule } from './notifications/notifications.module';
import { OrdersModule } from './orders/orders.module';
import { PaymentsModule } from './payments/payments.module';
import { PrismaModule } from './prisma/prisma.module';
import { ProductsModule } from './products/products.module';
import { RefundsModule } from './refunds/refunds.module';
import { ReturnsModule } from './returns/returns.module';
import { ReviewsModule } from './reviews/reviews.module';
import { SearchKeywordsModule } from './search-keywords/search-keywords.module';
import { SellerModule } from './seller/seller.module';
import { ShopsModule } from './shops/shops.module';
import { PurchasesModule } from './purchases/purchases.module';
import { SupportModule } from './support/support.module';
import { SupplierReturnsModule } from './supplier-returns/supplier-returns.module';
import { SuppliersModule } from './suppliers/suppliers.module';
import { UploadsModule } from './uploads/uploads.module';
import { UsersModule } from './users/users.module';
import { VariantsModule } from './variants/variants.module';
import { WarehousesModule } from './warehouses/warehouses.module';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env'],
      validate: validateEnv,
    }),
    ThrottlerModule.forRoot([
      {
        name: 'default',
        ttl: 60_000,
        limit: 120,
      },
    ]),
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        connection: {
          url: config.get<string>('REDIS_URL') || 'redis://localhost:6379',
          maxRetriesPerRequest: null,
          enableReadyCheck: false,
          retryStrategy: (times: number) => Math.min(times * 1000, 10_000),
        },
      }),
    }),
    PrismaModule,
    AuditModule,
    NotificationsModule,
    EmbeddingModule,
    MailModule,
    AuthModule,
    UsersModule,
    CategoriesModule,
    BrandsModule,
    HeroModule,
    ProductsModule,
    VariantsModule,
    InventoryModule,
    WarehousesModule,
    CartModule,
    OrdersModule,
    PaymentsModule,
    ReviewsModule,
    SearchKeywordsModule,
    CouponsModule,
    AdminModule,
    ShopsModule,
    SellerModule,
    FinanceModule,
    DeliveriesModule,
    SuppliersModule,
    PurchasesModule,
    RefundsModule,
    ReturnsModule,
    SupplierReturnsModule,
    UploadsModule,
    SupportModule,
  ],
  controllers: [AppController],
  providers: [
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_INTERCEPTOR, useClass: CacheInterceptor },
    { provide: APP_INTERCEPTOR, useClass: LoggingInterceptor },
  ],
})
export class AppModule {}
