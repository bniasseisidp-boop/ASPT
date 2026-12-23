import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from './prisma.service.js';
import { MailService } from './mail.service.js';
import { ConfigService } from '@nestjs/config';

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
    private readonly config: ConfigService,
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
      const appOrigin = this.config.get<string>('APP_ORIGIN') ?? '';
      const html = `
        <div style="margin:0;padding:32px;background:#eef3f7;font-family:Arial,sans-serif;color:#17211d">
          <div style="max-width:620px;margin:auto;background:#fff;border:1px solid #dde6ec;border-radius:16px;overflow:hidden">
            <div style="padding:22px 28px;background:#173d6b;color:#fff">
              <table role="presentation" width="100%"><tr><td>
                <img src="${appOrigin}/logo-aspt.png" alt="ASPT" style="height:54px;vertical-align:middle" />
              </td><td style="text-align:right;color:#dbe7f0;font-size:12px">GESTION DE STOCK</td></tr></table>
            </div>
            <div style="padding:28px">
              <div style="display:inline-block;padding:7px 10px;border-radius:20px;background:#fff3e7;color:#925b20;font-size:12px;font-weight:bold">${subjectPrefix}</div>
              <h1 style="margin:16px 0 8px;font-size:24px;color:#173d6b">Réapprovisionnement requis</h1>
              <p style="line-height:1.6;color:#52616a">Bonjour,<br>Le niveau de stock suivant nécessite une vérification immédiate.</p>
              <table role="presentation" width="100%" style="margin:18px 0;border-collapse:collapse">
                <tr><td style="padding:12px;border:1px solid #e5ebef;color:#78858f">Article</td><td style="padding:12px;border:1px solid #e5ebef;font-weight:bold">${stock.item.name}</td></tr>
                <tr><td style="padding:12px;border:1px solid #e5ebef;color:#78858f">Établissement</td><td style="padding:12px;border:1px solid #e5ebef">${stock.sector.establishment.name}</td></tr>
                <tr><td style="padding:12px;border:1px solid #e5ebef;color:#78858f">Secteur</td><td style="padding:12px;border:1px solid #e5ebef">${stock.sector.name}</td></tr>
                <tr><td style="padding:12px;border:1px solid #e5ebef;color:#78858f">Quantité restante</td><td style="padding:12px;border:1px solid #e5ebef;color:#a63e3e;font-size:18px;font-weight:bold">${stock.quantity} ${stock.item.unit}</td></tr>
                <tr><td style="padding:12px;border:1px solid #e5ebef;color:#78858f">Seuil d’alerte</td><td style="padding:12px;border:1px solid #e5ebef">${stock.item.threshold} ${stock.item.unit}</td></tr>
              </table>
              <div style="padding:14px;border-left:4px solid #f3bc54;background:#fff8e8;color:#6c5a34">
                <strong>Action recommandée :</strong> vérifier le besoin auprès du service concerné, puis enregistrer la réception du réapprovisionnement dans ASPT.
              </div>
              ${appOrigin ? `<p style="margin:24px 0 0"><a href="${appOrigin}" style="display:inline-block;padding:12px 18px;border-radius:8px;background:#235d92;color:#fff;text-decoration:none;font-weight:bold">Ouvrir ASPT</a></p>` : ''}
            </div>
            <div style="padding:14px 28px;background:#f7f9fa;color:#87939b;font-size:11px;text-align:center">Agence Sénégalaise de Promotion Touristique · ASPT</div>
          </div>
        </div>`;
      await this.mail.sendHtml(addresses, `${subjectPrefix} : ${stock.item.name}`, html);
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
