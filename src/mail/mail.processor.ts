import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { MailPayload, MailService } from './mail.service';

@Processor('mail', { concurrency: 3 })
export class MailProcessor extends WorkerHost {
  private readonly logger = new Logger(MailProcessor.name);

  constructor(private readonly mailService: MailService) {
    super();
  }

  async process(job: Job<MailPayload>): Promise<{ messageId: string }> {
    const info = await this.mailService.sendNow(job.data);
    return { messageId: String(info.messageId) };
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<MailPayload> | undefined, error: Error): void {
    this.logger.error(`Mail job ${job?.id ?? 'unknown'} failed: ${error.message}`);
  }
}
