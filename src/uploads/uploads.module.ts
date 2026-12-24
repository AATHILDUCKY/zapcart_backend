import { Module } from '@nestjs/common';
import { StorageService } from './storage.service';
import { UploadAccessGuard, UploadsController } from './uploads.controller';

@Module({
  controllers: [UploadsController],
  providers: [StorageService, UploadAccessGuard],
  exports: [StorageService],
})
export class UploadsModule {}
