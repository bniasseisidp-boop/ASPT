import { Test, TestingModule } from '@nestjs/testing';
import { AppService } from './app.service.js';
import { MailService } from './mail.service.js';
import { PrismaService } from './prisma.service.js';
import { StockAlertsService } from './stock-alerts.service.js';
import { ConfigService } from '@nestjs/config';

describe('AppService', () => {
  let appService: AppService;
  const queryRaw = vi.fn().mockResolvedValue([]);

  beforeEach(async () => {
    const app: TestingModule = await Test.createTestingModule({
      providers: [
        AppService,
        { provide: PrismaService, useValue: { $queryRaw: queryRaw } },
        { provide: MailService, useValue: {} },
        { provide: StockAlertsService, useValue: {} },
        { provide: ConfigService, useValue: { get: vi.fn().mockReturnValue('https://example.org') } },
      ],
    }).compile();

    appService = app.get<AppService>(AppService);
  });

  it('checks database connectivity before reporting a healthy status', async () => {
    await expect(appService.health()).resolves.toEqual({ status: 'ok' });
    expect(queryRaw).toHaveBeenCalledOnce();
  });
});
