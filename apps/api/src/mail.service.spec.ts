import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { MailService } from './mail.service.js';
import { PrismaService } from './prisma.service.js';

describe('MailService', () => {
  it('encrypts SMTP credentials at rest and does not return them in public settings', async () => {
    let encryptedConfiguration: string | null = null;
    const prisma = {
      alertSettings: {
        upsert: vi.fn(async () => ({ smtpConfigEncrypted: encryptedConfiguration })),
        update: vi.fn(async (args: { data: { smtpConfigEncrypted: string } }) => {
          encryptedConfiguration = args.data.smtpConfigEncrypted;
          return {};
        }),
        findUnique: vi.fn(async () => ({ smtpConfigEncrypted: encryptedConfiguration })),
      },
    };
    const module = await Test.createTestingModule({
      providers: [
        MailService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { getOrThrow: () => '07'.repeat(32) } },
      ],
    }).compile();
    const service = module.get(MailService);

    await service.updateSettings({
      host: 'smtp.example.org',
      port: 587,
      secure: false,
      fromAddress: 'stock@example.org',
      username: 'mailer@example.org',
      password: 'smtp-app-secret',
    });

    expect(encryptedConfiguration).not.toContain('smtp-app-secret');
    await expect(service.publicSettings()).resolves.toEqual({
      configured: true,
      host: 'smtp.example.org',
      port: 587,
      secure: false,
      fromAddress: 'stock@example.org',
    });
  });
});
