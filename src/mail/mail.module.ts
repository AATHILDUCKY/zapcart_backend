import { BullModule } from '@nestjs/bullmq';
import { Global, Module } from '@nestjs/common';
import { MailProcessor } from './mail.processor';
import { MailService } from './mail.service';

@Global()
@Module({
  imports: [BullModule.registerQueue({ name: 'mail' })],
  providers: [MailService, MailProcessor],
  exports: [MailService],
})
export class MailModule {}
