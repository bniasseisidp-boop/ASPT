import { ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Role } from './generated/prisma/client.js';
import { AppService } from './app.service.js';
import type { AuthenticatedRequest } from './auth.guard.js';
import { MailService } from './mail.service.js';
import { PrismaService } from './prisma.service.js';
import { StockAlertsService } from './stock-alerts.service.js';
import { ConfigService } from '@nestjs/config';

function requestServiceWithStock(available: number) {
  const createdRequest = { id: 'request-id', quantity: available };
  const transaction = {
    stockLevel: { findUnique: vi.fn().mockResolvedValue({ quantity: available }) },
    stockRequest: { create: vi.fn().mockResolvedValue(createdRequest) },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
  };
  const prisma = {
    sector: {
      findFirst: vi.fn().mockResolvedValue({ id: 'sector-id' }),
      findUnique: vi.fn().mockResolvedValue({ id: 'sector-id', establishmentId: 'establishment-id' }),
      findMany: vi.fn(),
    },
    userMembership: {
      findMany: vi.fn().mockResolvedValue([{ sectorId: 'sector-id', establishmentId: 'establishment-id' }]),
    },
    user: {
      findFirst: vi.fn().mockResolvedValue({
        id: 'user-id',
        memberships: [{ sectorId: 'sector-id' }],
      }),
    },
    item: { findFirst: vi.fn().mockResolvedValue({ id: 'item-id', unit: 'pièce(s)' }) },
    $transaction: vi.fn(
      async (callback: (client: typeof transaction) => Promise<unknown>) => callback(transaction),
    ),
  };

  return Test.createTestingModule({
    providers: [
      AppService,
      { provide: PrismaService, useValue: prisma },
      { provide: MailService, useValue: {} },
      { provide: StockAlertsService, useValue: {} },
      { provide: ConfigService, useValue: { get: vi.fn().mockReturnValue('https://example.org') } },
    ],
  }).compile().then((module) => ({
    service: module.get(AppService),
    transaction,
  }));
}

function receiptCorrectionService(available: number) {
  const original = {
    id: 'entry-id',
    kind: 'ENTRY',
    correctionOfId: null,
    itemId: 'item-id',
    sectorId: 'sector-id',
    quantity: 10,
    reference: 'MVT-ORIGINAL',
    corrections: [],
  };
  const transaction = {
    stockLevel: {
      findUnique: vi.fn().mockResolvedValue({ quantity: available }),
      updateMany: vi.fn().mockResolvedValue({ count: available >= 3 ? 1 : 0 }),
    },
    movement: { create: vi.fn().mockResolvedValue({ id: 'correction-id', delta: -3 }) },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
  };
  const prisma = {
    movement: { findUnique: vi.fn().mockResolvedValue(original) },
    sector: { findFirst: vi.fn().mockResolvedValue({ id: 'sector-id' }) },
    userMembership: {
      findMany: vi.fn().mockResolvedValue([{ sectorId: 'sector-id', establishmentId: 'establishment-id' }]),
    },
    $transaction: vi.fn(
      async (callback: (client: typeof transaction) => Promise<unknown>) => callback(transaction),
    ),
  };
  const stockAlerts = { notifyOnLowStock: vi.fn().mockResolvedValue(undefined) };

  return Test.createTestingModule({
    providers: [
      AppService,
      { provide: PrismaService, useValue: prisma },
      { provide: MailService, useValue: {} },
      { provide: StockAlertsService, useValue: stockAlerts },
      { provide: ConfigService, useValue: { get: vi.fn().mockReturnValue('https://example.org') } },
    ],
  }).compile().then((module) => ({
    service: module.get(AppService),
    transaction,
    stockAlerts,
  }));
}

const authenticatedUser = {
  auth: { userId: 'user-id', role: Role.USER },
  ip: '127.0.0.1',
  get: vi.fn().mockReturnValue('test-agent'),
} as unknown as AuthenticatedRequest;
const stockManager = {
  auth: { userId: 'manager-id', role: Role.STOCK_MANAGER },
  ip: '127.0.0.1',
  get: vi.fn().mockReturnValue('test-agent'),
} as unknown as AuthenticatedRequest;

describe('AppService.deleteSector', () => {
  it('refuses to delete a sector still used by stock data', async () => {
    const prisma = {
      sector: {
        findFirst: vi.fn().mockResolvedValue({ id: 'sector-id', name: 'Licence 1', establishmentId: 'establishment-id' }),
      },
      stockLevel: { count: vi.fn().mockResolvedValue(1) },
      stockRequest: { count: vi.fn().mockResolvedValue(0) },
      movement: { count: vi.fn().mockResolvedValue(0) },
      userMembership: { count: vi.fn().mockResolvedValue(0) },
      stockAlertRecipient: { count: vi.fn().mockResolvedValue(0) },
      auditLog: { create: vi.fn() },
    };
    const app = await Test.createTestingModule({
      providers: [
        AppService,
        { provide: PrismaService, useValue: prisma },
        { provide: MailService, useValue: {} },
        { provide: StockAlertsService, useValue: {} },
        { provide: ConfigService, useValue: { get: vi.fn().mockReturnValue('https://example.org') } },
      ],
    }).compile();
    const service = app.get(AppService);

    await expect(service.deleteSector('sector-id', stockManager)).rejects.toThrow(
      'Ce secteur est encore utilisé par des données ou des affectations.',
    );
  });
});

describe('AppService.createRequest', () => {
  it('rejects a request greater than the available stock', async () => {
    const { service, transaction } = await requestServiceWithStock(2);

    await expect(service.createRequest(
      { itemId: 'item-id', sectorId: 'sector-id', quantity: 3 },
      authenticatedUser,
    )).rejects.toThrow(new ConflictException('Stock insuffisant. Quantité disponible : 2 pièce(s).'));

    expect(transaction.stockRequest.create).not.toHaveBeenCalled();
  });

  it('rejects a request when no stock level exists', async () => {
    const { service, transaction } = await requestServiceWithStock(0);

    await expect(service.createRequest(
      { itemId: 'item-id', sectorId: 'sector-id', quantity: 1 },
      authenticatedUser,
    )).rejects.toThrow('Stock insuffisant. Quantité disponible : 0 pièce(s).');

    expect(transaction.stockRequest.create).not.toHaveBeenCalled();
  });

  it('accepts a request equal to the available stock', async () => {
    const { service, transaction } = await requestServiceWithStock(2);

    await expect(service.createRequest(
      { itemId: 'item-id', sectorId: 'sector-id', quantity: 2 },
      authenticatedUser,
    )).resolves.toMatchObject({ quantity: 2 });

    expect(transaction.stockRequest.create).toHaveBeenCalledOnce();
  });

  it('records a receipt correction as an auditable compensating movement', async () => {
    const { service, transaction, stockAlerts } = await receiptCorrectionService(10);

    await expect(service.correctStockEntry(
      'entry-id',
      { quantity: 7 },
      stockManager,
    )).resolves.toMatchObject({ id: 'correction-id' });

    expect(transaction.stockLevel.updateMany).toHaveBeenCalledWith({
      where: { itemId: 'item-id', sectorId: 'sector-id', quantity: { gte: 3 } },
      data: { quantity: { increment: -3 } },
    });
    expect(transaction.movement.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ correctionOfId: 'entry-id', delta: -3 }),
    }));
    expect(stockAlerts.notifyOnLowStock).toHaveBeenCalledWith('item-id', 'sector-id', 10, 7);
  });

  it('rejects a receipt correction that would make available stock negative', async () => {
    const { service, transaction } = await receiptCorrectionService(2);

    await expect(service.correctStockEntry(
      'entry-id',
      { quantity: 7 },
      stockManager,
    )).rejects.toThrow('Cette correction ferait passer le stock disponible sous zéro.');

    expect(transaction.movement.create).not.toHaveBeenCalled();
  });
});
