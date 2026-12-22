import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from './prisma.service.js';
import { MailService } from './mail.service.js';

function dakarDate(value: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Dakar',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(value);
  const part = (type: 'year' | 'month' | 'day') => parts.find((entry) => entry.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

@Injectable()
export class StockAlertsService {
  private readonly logger = new Logger(StockAlertsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
  ) {}

  async notifyOnLowStock(itemId: string, sectorId: string, previous: number | null, current: number): Promise<void> {
    try {
      const stock = await this.prisma.stockLevel.findUnique({
        where: { itemId_sectorId: { itemId, sectorId } },
        include: { item: true, sector: { include: { establishment: true } } },
      });
      if (!stock) return;
      if (current > stock.item.threshold) {
        await this.prisma.stockLevel.update({
          where: { id: stock.id },
          data: { lastAlertAt: null },
        });
        return;
      }
      if ((previous === null || previous > stock.item.threshold) && current <= stock.item.threshold) {
        await this.sendAlert(stock, 'Alerte stock bas');
      }
    } catch (error) {
      this.logger.error(
        `Échec de traitement de l’alerte pour l’article ${itemId}, secteur ${sectorId}.`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  @Cron('* * * * *', { timeZone: 'Africa/Dakar' })
  async sendDailyReminders(): Promise<void> {
    const settings = await this.prisma.alertSettings.findUnique({
      where: { id: 1 },
      select: { dailyReminderTime: true },
    });
    if (!settings || this.currentDakarTime() !== settings.dailyReminderTime) return;

    const today = dakarDate(new Date());
    const lowStock = await this.prisma.stockLevel.findMany({
      where: {
        item: { archivedAt: null },
        sector: { archivedAt: null, establishment: { archivedAt: null } },
      },
      include: { item: true, sector: { include: { establishment: true } } },
    });
    for (const stock of lowStock) {
      if (stock.quantity > stock.item.threshold || (stock.lastAlertAt && dakarDate(stock.lastAlertAt) === today)) continue;
      await this.sendAlert(stock, 'Rappel quotidien : stock bas');
    }
  }

  private async sendAlert(
    stock: {
      id: string;
      itemId: string;
      sectorId: string;
      quantity: number;
      item: { name: string; unit: string; threshold: number };
      sector: { name: string; establishment: { name: string } };
    },
    subjectPrefix: string,
  ): Promise<void> {
    const recipients = await this.prisma.stockAlertRecipient.findMany({
      where: { sectorId: stock.sectorId, user: { active: true } },
      select: { user: { select: { email: true } } },
    });
    const addresses = recipients.map((recipient) => recipient.user.email);
    if (addresses.length === 0) return;
    try {
      await this.mail.send(
        addresses,
        `${subjectPrefix} : ${stock.item.name}`,
        [
          'Le stock est au seuil d’alerte ou en dessous.',
          `Article : ${stock.item.name}`,
          `Établissement : ${stock.sector.establishment.name}`,
          `Secteur : ${stock.sector.name}`,
          `Quantité restante : ${stock.quantity} ${stock.item.unit}`,
          `Seuil d’alerte : ${stock.item.threshold} ${stock.item.unit}`,
          'Action : vérifier le besoin et enregistrer le réapprovisionnement.',
        ].join('\n'),
      );
      await this.prisma.stockLevel.update({
        where: { id: stock.id },
        data: { lastAlertAt: new Date() },
      });
    } catch (error) {
      this.logger.error(
        `Échec d’envoi de l’alerte pour l’article ${stock.itemId}, secteur ${stock.sectorId}.`,
        error instanceof Error ? error.stack : String(error),
      );
    }
  }

  private currentDakarTime(): string {
    return new Intl.DateTimeFormat('fr-FR', {
      timeZone: 'Africa/Dakar',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(new Date());
  }
}
