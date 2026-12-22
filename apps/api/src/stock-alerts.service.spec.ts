import { Test } from '@nestjs/testing';
import { StockAlertsService } from './stock-alerts.service.js';
import { MailService } from './mail.service.js';
import { PrismaService } from './prisma.service.js';

describe('StockAlertsService', () => {
  it('emails active sector recipients when stock crosses its alert threshold', async () => {
    const stock = {
      id: 'stock-id',
      itemId: 'item-id',
      sectorId: 'sector-id',
      quantity: 4,
      item: { name: 'Papier', unit: 'ramette(s)', threshold: 5 },
      sector: { name: 'Administration', establishment: { name: 'ASPT' } },
    };
    const prisma = {
      stockLevel: {
        findUnique: vi.fn().mockResolvedValue(stock),
        update: vi.fn().mockResolvedValue(stock),
      },
      stockAlertRecipient: {
        findMany: vi.fn().mockResolvedValue([{ user: { email: 'stock@example.org' } }]),
      },
    };
    const mail = { send: vi.fn().mockResolvedValue(undefined) };
    const module = await Test.createTestingModule({
      providers: [
        StockAlertsService,
        { provide: PrismaService, useValue: prisma },
        { provide: MailService, useValue: mail },
      ],
    }).compile();

    await module.get(StockAlertsService).notifyOnLowStock('item-id', 'sector-id', 6, 4);

    expect(mail.send).toHaveBeenCalledWith(
      ['stock@example.org'],
      'Alerte stock bas : Papier',
      expect.stringContaining('Quantité restante : 4 ramette(s)'),
    );
    expect(prisma.stockLevel.update).toHaveBeenCalledOnce();
  });

  it('clears the reminder marker when stock is above the threshold', async () => {
    const stock = {
      id: 'stock-id',
      itemId: 'item-id',
      sectorId: 'sector-id',
      quantity: 6,
      item: { name: 'Papier', unit: 'ramette(s)', threshold: 5 },
      sector: { name: 'Administration', establishment: { name: 'ASPT' } },
    };
    const prisma = {
      stockLevel: {
        findUnique: vi.fn().mockResolvedValue(stock),
        update: vi.fn().mockResolvedValue(stock),
      },
      stockAlertRecipient: { findMany: vi.fn() },
    };
    const mail = { send: vi.fn() };
    const module = await Test.createTestingModule({
      providers: [
        StockAlertsService,
        { provide: PrismaService, useValue: prisma },
        { provide: MailService, useValue: mail },
      ],
    }).compile();

    await module.get(StockAlertsService).notifyOnLowStock('item-id', 'sector-id', 4, 6);

    expect(mail.send).not.toHaveBeenCalled();
    expect(prisma.stockLevel.update).toHaveBeenCalledWith({
      where: { id: 'stock-id' },
      data: { lastAlertAt: null },
    });
  });
});
