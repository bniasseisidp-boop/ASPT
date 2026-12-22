import { MiddlewareConsumer, Module, NestModule, RequestMethod } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { ScheduleModule } from '@nestjs/schedule';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { SessionGuard } from './auth.guard.js';
import { RolesGuard } from './roles.guard.js';
import { CsrfMiddleware } from './csrf.middleware.js';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { PrismaModule } from './prisma.service.js';
import { HealthController } from './health.controller.js';
import { MailService } from './mail.service.js';
import { StockAlertsService } from './stock-alerts.service.js';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: (configuration: Record<string, unknown>) => {
        for (const key of ['DATABASE_URL', 'APP_ORIGIN', 'APP_ENCRYPTION_KEY', 'BOOTSTRAP_TOKEN']) {
          if (typeof configuration[key] !== 'string' || !configuration[key]) {
            throw new Error(`Missing required environment variable: ${key}`);
          }
        }
        if (!/^[\da-f]{64}$/i.test(configuration.APP_ENCRYPTION_KEY as string)) {
          throw new Error('APP_ENCRYPTION_KEY must be 32 bytes encoded as hexadecimal.');
        }
        if (
          !Number.isInteger(Number(configuration.SESSION_TTL_HOURS))
          || Number(configuration.SESSION_TTL_HOURS) < 1
        ) {
          throw new Error('SESSION_TTL_HOURS must be a positive integer.');
        }
        return configuration;
      },
    }),
    ThrottlerModule.forRoot([{ ttl: 60_000, limit: 120 }]),
    ScheduleModule.forRoot(),
    PrismaModule,
  ],
  controllers: [AuthController, AppController, HealthController],
  providers: [
    AppService,
    MailService,
    StockAlertsService,
    AuthService,
    SessionGuard,
    RolesGuard,
    CsrfMiddleware,
    { provide: APP_GUARD, useClass: ThrottlerGuard },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CsrfMiddleware).forRoutes({ path: '{*path}', method: RequestMethod.ALL });
  }
}
