import {
  CallHandler,
  ExecutionContext,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { Observable } from 'rxjs';
import { finalize } from 'rxjs/operators';

/**
 * Request logger tuned for production: errors, slow requests and mutations are
 * always logged; routine fast GETs are skipped to cut log I/O noise.
 * Set LOG_HTTP_ALL=true to log every request.
 */
@Injectable()
export class LoggingInterceptor implements NestInterceptor {
  private readonly logger = new Logger('HTTP');
  private readonly logAll = process.env.LOG_HTTP_ALL === 'true';
  private readonly slowMs = Number(process.env.SLOW_REQUEST_MS || 700);

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest<Request & { user?: { id?: string } }>();
    const response = http.getResponse<Response>();
    const startedAt = Date.now();
    const { method, originalUrl } = request;
    const userId = request.user?.id;

    return next.handle().pipe(
      finalize(() => {
        const duration = Date.now() - startedAt;
        const status = response.statusCode;
        const line = `${method} ${originalUrl} ${status} ${duration}ms${userId ? ` user=${userId}` : ''}`;
        if (status >= 500) this.logger.error(line);
        else if (status >= 400) this.logger.warn(line);
        else if (this.logAll || duration >= this.slowMs || (method !== 'GET' && method !== 'OPTIONS')) {
          this.logger.log(line);
        }
      }),
    );
  }
}
