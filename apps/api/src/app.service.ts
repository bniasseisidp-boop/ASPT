import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { MovementKind, Prisma, RequestStatus, Role } from './generated/prisma/client.js';
import * as argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import { PrismaService } from './prisma.service.js';
import type {
  CorrectReceiptDto,
  CreateEstablishmentDto,
  CreateItemDto,
  CreateRequestDto,
  CreateSectorDto,
  CreateUserDto,
  RequestDecisionDto,
  StockAdjustmentDto,
  StockEntryDto,
  UpdateAlertRecipientsDto,
  UpdateAlertScheduleDto,
  UpdateSmtpSettingsDto,
} from './data.dto.js';
import type { AuthenticatedRequest } from './auth.guard.js';
import { MailService } from './mail.service.js';
import { StockAlertsService } from './stock-alerts.service.js';
import { ConfigService } from '@nestjs/config';
import PDFDocument from 'pdfkit';
import type { ResetSystemDto } from './auth.dto.js';

const ADMIN_ROLES: Role[] = [Role.SUPER_ADMIN, Role.ADMIN];
const STOCK_ROLES: Role[] = [...ADMIN_ROLES, Role.STOCK_MANAGER];

function reference(prefix: string): string {
  const date = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  const suffix = randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${date}-${suffix}`;
}

@Injectable()
export class AppService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
    private readonly stockAlerts: StockAlertsService,
    private readonly config: ConfigService,
  ) {}

  async health(): Promise<{ status: string }> {
    await this.prisma.$queryRaw`SELECT 1`;
    return { status: 'ok' };
  }

  async dashboard(request: AuthenticatedRequest) {
    const sectorIds = await this.accessibleSectorIds(request);
    const [items, requests, lowStock] = await Promise.all([
      this.prisma.item.count({ where: { archivedAt: null } }),
      this.prisma.stockRequest.count({
        where: {
          sectorId: { in: sectorIds },
          status: RequestStatus.PENDING,
        },
      }),
      this.prisma.stockLevel.findMany({
        where: {
          sectorId: { in: sectorIds },
          item: { archivedAt: null },
        },
        include: { item: true, sector: true },
      }),
    ]);
    const low = lowStock.filter((row) => row.quantity <= row.item.threshold);
    const recent = await this.prisma.movement.findMany({
      where: { sectorId: { in: sectorIds } },
      include: { item: true, sector: { include: { establishment: true } }, actor: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
      take: 8,
    });
    return {
      itemCount: items,
      pendingRequests: requests,
      lowStockCount: low.length,
      lowStock: low.slice(0, 8),
      recentMovements: recent,
    };
  }

  async listEstablishments(request: AuthenticatedRequest) {
    if (ADMIN_ROLES.includes(request.auth.role as Role)) {
      return this.prisma.establishment.findMany({
        where: { archivedAt: null },
        include: { sectors: { where: { archivedAt: null }, orderBy: { name: 'asc' } } },
        orderBy: { name: 'asc' },
      });
    }
    const memberships = await this.prisma.userMembership.findMany({
      where: { userId: request.auth.userId },
      select: { establishmentId: true },
      distinct: ['establishmentId'],
    });
    return this.prisma.establishment.findMany({
      where: { id: { in: memberships.map((entry) => entry.establishmentId) }, archivedAt: null },
      include: { sectors: { where: { archivedAt: null }, orderBy: { name: 'asc' } } },
      orderBy: { name: 'asc' },
    });
  }

  async createEstablishment(dto: CreateEstablishmentDto, request: AuthenticatedRequest) {
    try {
      const establishment = await this.prisma.establishment.create({
        data: { name: dto.name.trim() },
      });
      await this.audit(request, 'ESTABLISHMENT_CREATED', 'Establishment', establishment.id);
      return establishment;
    } catch (error) {
      if (this.isUniqueViolation(error)) throw new ConflictException('Un établissement porte déjà ce nom.');
      throw error;
    }
  }

  async createSector(dto: CreateSectorDto, request: AuthenticatedRequest) {
    const establishment = await this.prisma.establishment.findFirst({
      where: { id: dto.establishmentId, archivedAt: null },
    });
    if (!establishment) throw new NotFoundException('Établissement introuvable.');
    try {
      const sector = await this.prisma.sector.create({
        data: { name: dto.name.trim(), establishmentId: establishment.id },
      });
      await this.audit(request, 'SECTOR_CREATED', 'Sector', sector.id);
      return sector;
    } catch (error) {
      if (this.isUniqueViolation(error)) throw new ConflictException('Ce secteur existe déjà dans cet établissement.');
      throw error;
    }
  }

  async deleteEstablishment(id: string, request: AuthenticatedRequest) {
    const establishment = await this.prisma.establishment.findFirst({
      where: { id, archivedAt: null },
      select: { id: true, name: true },
    });
    if (!establishment) throw new NotFoundException('Établissement introuvable.');

    const [activeSectors, memberships, sectors] = await Promise.all([
      this.prisma.sector.count({ where: { establishmentId: id, archivedAt: null } }),
      this.prisma.userMembership.count({ where: { establishmentId: id } }),
      this.prisma.sector.findMany({
        where: { establishmentId: id },
        select: { id: true },
      }),
    ]);
    if (activeSectors > 0 || memberships > 0) {
      throw new ConflictException('Cet établissement est encore utilisé. Retirez ses secteurs et affectations avant la suppression.');
    }
    if (sectors.length > 0) {
      throw new ConflictException('Cet établissement contient des secteurs. Supprimez-les avant l’établissement.');
    }

    await this.prisma.establishment.update({
      where: { id },
      data: { archivedAt: new Date() },
    });
    await this.audit(request, 'ESTABLISHMENT_DELETED', 'Establishment', id);
    return { deleted: true };
  }

  async deleteSector(id: string, request: AuthenticatedRequest) {
    const sector = await this.prisma.sector.findFirst({
      where: { id, archivedAt: null },
      select: { id: true, name: true, establishmentId: true },
    });
    if (!sector) throw new NotFoundException('Secteur introuvable.');

    const [
      stockLevels,
      requests,
      movements,
      memberships,
      alertRecipients,
    ] = await Promise.all([
      this.prisma.stockLevel.count({ where: { sectorId: id } }),
      this.prisma.stockRequest.count({ where: { sectorId: id } }),
      this.prisma.movement.count({ where: { sectorId: id } }),
      this.prisma.userMembership.count({ where: { sectorId: id } }),
      this.prisma.stockAlertRecipient.count({ where: { sectorId: id } }),
    ]);
    if (stockLevels + requests + movements + memberships + alertRecipients > 0) {
      throw new ConflictException('Ce secteur est encore utilisé par des données ou des affectations. Il ne peut pas être supprimé.');
    }

    await this.prisma.sector.update({
      where: { id },
      data: { archivedAt: new Date() },
    });
    await this.audit(request, 'SECTOR_DELETED', 'Sector', id);
    return { deleted: true };
  }

  async listSectors(request: AuthenticatedRequest) {
    const sectorIds = await this.accessibleSectorIds(request);
    return this.prisma.sector.findMany({
      where: { id: { in: sectorIds }, archivedAt: null, establishment: { archivedAt: null } },
      include: { establishment: { select: { id: true, name: true } } },
      orderBy: [{ establishment: { name: 'asc' } }, { name: 'asc' }],
    });
  }

  async listUsers(request: AuthenticatedRequest) {
    if (!ADMIN_ROLES.includes(request.auth.role as Role)) throw new ForbiddenException();
    return this.prisma.user.findMany({
      where: { deletedAt: null },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        active: true,
        totpEnabled: true,
        createdAt: true,
        memberships: { include: { establishment: { select: { id: true, name: true } }, sector: { select: { id: true, name: true } } } },
      },
      orderBy: { name: 'asc' },
    });
  }

  async getAlertSettings(request: AuthenticatedRequest) {
    if (!ADMIN_ROLES.includes(request.auth.role as Role)) throw new ForbiddenException();
    const [settings, recipients, smtp] = await Promise.all([
      this.prisma.alertSettings.upsert({
        where: { id: 1 },
        create: { id: 1 },
        update: {},
        select: { dailyReminderTime: true },
      }),
      this.prisma.stockAlertRecipient.findMany({
        include: {
          sector: { include: { establishment: { select: { name: true } } } },
          user: { select: { id: true, name: true, email: true, active: true } },
        },
      }),
      this.mail.publicSettings(),
    ]);
    return {
      dailyReminderTime: settings.dailyReminderTime,
      smtpConfigured: smtp.configured,
      recipients,
    };
  }

  async setAlertRecipients(
    sectorId: string,
    dto: UpdateAlertRecipientsDto,
    request: AuthenticatedRequest,
  ) {
    if (!ADMIN_ROLES.includes(request.auth.role as Role)) throw new ForbiddenException();
    const sector = await this.prisma.sector.findFirst({
      where: { id: sectorId, archivedAt: null, establishment: { archivedAt: null } },
      select: { id: true },
    });
    if (!sector) throw new NotFoundException('Secteur introuvable.');
    const users = await this.prisma.user.findMany({
      where: { id: { in: dto.userIds }, active: true },
      select: { id: true },
    });
    if (users.length !== dto.userIds.length) {
      throw new ConflictException('Tous les destinataires doivent être des comptes actifs.');
    }
    await this.prisma.$transaction(async (transaction) => {
      await transaction.stockAlertRecipient.deleteMany({ where: { sectorId } });
      if (dto.userIds.length) {
        await transaction.stockAlertRecipient.createMany({
          data: dto.userIds.map((userId) => ({ sectorId, userId })),
        });
      }
    });
    await this.audit(request, 'STOCK_ALERT_RECIPIENTS_UPDATED', 'Sector', sectorId);
    return this.getAlertSettings(request);
  }

  async setAlertSchedule(dto: UpdateAlertScheduleDto, request: AuthenticatedRequest) {
    if (!ADMIN_ROLES.includes(request.auth.role as Role)) throw new ForbiddenException();
    await this.prisma.alertSettings.upsert({
      where: { id: 1 },
      create: { id: 1, dailyReminderTime: dto.dailyReminderTime },
      update: { dailyReminderTime: dto.dailyReminderTime },
    });
    await this.audit(request, 'STOCK_ALERT_SCHEDULE_UPDATED', 'AlertSettings', '1');
    return this.getAlertSettings(request);
  }

  async getSmtpSettings(request: AuthenticatedRequest) {
    if (request.auth.role !== Role.SUPER_ADMIN) throw new ForbiddenException();
    return this.mail.publicSettings();
  }

  async setSmtpSettings(dto: UpdateSmtpSettingsDto, request: AuthenticatedRequest) {
    if (request.auth.role !== Role.SUPER_ADMIN) throw new ForbiddenException();
    const settings = await this.mail.updateSettings(dto);
    await this.audit(request, 'SMTP_SETTINGS_UPDATED', 'AlertSettings', '1');
    return settings;
  }

  async sendTestEmail(request: AuthenticatedRequest) {
    if (request.auth.role !== Role.SUPER_ADMIN) throw new ForbiddenException();
    const user = await this.prisma.user.findUnique({
      where: { id: request.auth.userId },
      select: { email: true },
    });
    if (!user) throw new NotFoundException('Compte super administrateur introuvable.');
    await this.mail.send(
      [user.email],
      'Test de configuration email ASPT',
      'La configuration SMTP de la plateforme ASPT fonctionne.',
    );
    await this.audit(request, 'SMTP_TEST_SENT', 'AlertSettings', '1');
    return { sent: true };
  }

  async createUser(dto: CreateUserDto, request: AuthenticatedRequest) {
    if (dto.role === Role.SUPER_ADMIN && request.auth.role !== Role.SUPER_ADMIN) {
      throw new ForbiddenException('Seul le super administrateur peut attribuer ce rôle.');
    }
    if (dto.role !== Role.ADMIN && dto.role !== Role.SUPER_ADMIN && dto.memberships.length === 0) {
      throw new ConflictException('Affectez cet utilisateur à au moins un établissement ou secteur.');
    }
    if (new Set(dto.memberships.map((membership) => `${membership.establishmentId}:${membership.sectorId ?? ''}`)).size !== dto.memberships.length) {
      throw new ConflictException('Les affectations ne doivent pas être dupliquées.');
    }
    for (const membership of dto.memberships) {
      if (membership.sectorId) {
        const sector = await this.prisma.sector.findFirst({
          where: {
            id: membership.sectorId,
            establishmentId: membership.establishmentId,
            archivedAt: null,
            establishment: { archivedAt: null },
          },
        });
        if (!sector) throw new ConflictException('Une affectation secteur/établissement est invalide.');
      } else {
        const establishment = await this.prisma.establishment.findFirst({
          where: { id: membership.establishmentId, archivedAt: null },
        });
        if (!establishment) throw new ConflictException('Une affectation établissement est invalide.');
      }
    }

    const temporaryPassword = randomBytes(18).toString('base64url');
    try {
      const user = await this.prisma.user.create({
        data: {
          name: dto.name.trim(),
          email: dto.email.trim().toLowerCase(),
          passwordHash: await argon2.hash(temporaryPassword, {
            type: argon2.argon2id,
            memoryCost: 19_456,
            timeCost: 2,
            parallelism: 1,
          }),
          role: dto.role,
          mustChangePassword: true,
          memberships: { create: dto.memberships },
        },
        select: { id: true, name: true, email: true, role: true, active: true },
      });
      await this.audit(request, 'USER_CREATED', 'User', user.id);
      const appOrigin = this.config.get<string>('APP_ORIGIN') ?? '';
      const html = `
        <div style="font-family:Arial,sans-serif;background:#f4f7fa;padding:32px;color:#17211d">
          <div style="max-width:580px;margin:auto;background:#fff;border-radius:12px;padding:28px">
            <img src="${appOrigin}/logo-aspt.png" alt="ASPT" style="height:58px" />
            <h1 style="font-size:22px;color:#173d6b">Bienvenue sur ASPT</h1>
            <p>Bonjour <strong>${user.name}</strong>, votre compte a été créé.</p>
            <p>Adresse de connexion : <strong>${user.email}</strong></p>
            <p>Mot de passe temporaire :</p>
            <div style="padding:14px;background:#eef4f8;border-radius:8px;font-size:20px;font-weight:bold;letter-spacing:1px">${temporaryPassword}</div>
            <p>À la première connexion, vous devrez configurer la double authentification puis remplacer ce mot de passe temporaire.</p>
            ${appOrigin ? `<p><a href="${appOrigin}" style="display:inline-block;padding:12px 18px;background:#235d92;color:#fff;text-decoration:none;border-radius:7px">Ouvrir ASPT</a></p>` : ''}
            <p style="font-size:12px;color:#78858f">Pour votre sécurité, ne transmettez jamais ce mot de passe par une autre voie.</p>
          </div>
        </div>`;
      try {
        await this.mail.sendHtml([user.email], 'Votre accès à la plateforme ASPT', html);
        await this.audit(request, 'USER_INVITATION_SENT', 'User', user.id);
        return { ...user, invitationSent: true };
      } catch (error) {
        await this.audit(request, 'USER_INVITATION_FAILED', 'User', user.id);
        return {
          ...user,
          invitationSent: false,
          invitationError: error instanceof Error ? error.message : 'Impossible d’envoyer l’e-mail.',
        };
      }
    } catch (error) {
      if (this.isUniqueViolation(error)) throw new ConflictException('Cette adresse e-mail est déjà utilisée.');
      throw error;
    }
  }

  async setUserActive(id: string, active: boolean, request: AuthenticatedRequest) {
    if (id === request.auth.userId && !active) throw new ConflictException('Vous ne pouvez pas désactiver votre propre compte.');
    const user = await this.prisma.user.update({
      where: { id },
      data: { active },
      select: { id: true, name: true, email: true, role: true, active: true },
    }).catch((error: unknown) => {
      if (this.isRecordNotFound(error)) throw new NotFoundException('Utilisateur introuvable.');
      throw error;
    });
    if (!active) {
      await this.prisma.authSession.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    await this.audit(request, active ? 'USER_ACTIVATED' : 'USER_DEACTIVATED', 'User', id);
    return user;
  }

  async deleteUser(id: string, request: AuthenticatedRequest) {
    if (id === request.auth.userId) {
      throw new ConflictException('Vous ne pouvez pas supprimer votre propre compte.');
    }
    const target = await this.prisma.user.findFirst({
      where: { id, deletedAt: null },
      select: { id: true, name: true, email: true, role: true },
    });
    if (!target) throw new NotFoundException('Utilisateur introuvable.');

    if (target.role === Role.SUPER_ADMIN) {
      const remainingSuperAdmins = await this.prisma.user.count({
        where: { role: Role.SUPER_ADMIN, active: true, deletedAt: null, id: { not: id } },
      });
      if (remainingSuperAdmins === 0) {
        throw new ConflictException('Vous ne pouvez pas supprimer le dernier super administrateur actif.');
      }
    }

    await this.prisma.$transaction(async (transaction) => {
      await transaction.authSession.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      await transaction.userMembership.deleteMany({ where: { userId: id } });
      await transaction.stockAlertRecipient.deleteMany({ where: { userId: id } });
      await transaction.twoFactorChallenge.deleteMany({ where: { userId: id } });
      await transaction.passwordResetToken.deleteMany({ where: { userId: id } });
      await transaction.user.update({
        where: { id },
        data: {
          deletedAt: new Date(),
          active: false,
          name: '[Compte supprimé]',
          email: `deleted-${randomBytes(12).toString('hex')}@deleted.invalid`,
          passwordHash: randomBytes(64).toString('hex'),
          totpSecretEncrypted: null,
        },
      });
    });
    await this.audit(request, 'USER_DELETED', 'User', id);
    return { deleted: true };
  }

  async listItems(request: AuthenticatedRequest) {
    const sectorIds = await this.accessibleSectorIds(request);
    return this.prisma.item.findMany({
      where: { archivedAt: null },
      include: {
        stock: {
          where: { sectorId: { in: sectorIds } },
          include: { sector: { include: { establishment: true } } },
          orderBy: { sector: { name: 'asc' } },
        },
      },
      orderBy: { name: 'asc' },
    });
  }

  async createItem(dto: CreateItemDto, request: AuthenticatedRequest) {
    const duplicate = await this.prisma.item.findFirst({
      where: { name: { equals: dto.name.trim(), mode: 'insensitive' }, archivedAt: null },
    });
    if (duplicate) throw new ConflictException('Un article portant ce nom existe déjà.');
    const item = await this.prisma.item.create({
      data: {
        name: dto.name.trim(),
        category: dto.category.trim(),
        unit: dto.unit.trim(),
        threshold: dto.threshold,
      },
    });
    await this.audit(request, 'ITEM_CREATED', 'Item', item.id);
    return item;
  }

  async deleteItem(id: string, request: AuthenticatedRequest) {
    const item = await this.prisma.item.findFirst({
      where: { id, archivedAt: null },
      select: { id: true, name: true },
    });
    if (!item) throw new NotFoundException('Article introuvable.');
    const [stockLevels, requests, movements] = await Promise.all([
      this.prisma.stockLevel.count({ where: { itemId: id } }),
      this.prisma.stockRequest.count({ where: { itemId: id } }),
      this.prisma.movement.count({ where: { itemId: id } }),
    ]);
    if (stockLevels + requests + movements > 0) {
      throw new ConflictException('Cet article possède encore des données de stock ou des opérations. Corrigez ou annulez-les avant la suppression.');
    }
    await this.prisma.item.update({
      where: { id },
      data: { archivedAt: new Date() },
    });
    await this.audit(request, 'ITEM_DELETED', 'Item', id);
    return { deleted: true };
  }

  async listStock(request: AuthenticatedRequest) {
    const sectorIds = await this.accessibleSectorIds(request);
    return this.prisma.stockLevel.findMany({
      where: {
        sectorId: { in: sectorIds },
        item: { archivedAt: null },
        sector: { archivedAt: null, establishment: { archivedAt: null } },
      },
      include: { item: true, sector: { include: { establishment: true } } },
      orderBy: [{ item: { name: 'asc' } }, { sector: { name: 'asc' } }],
    });
  }

  async createStockEntry(dto: StockEntryDto, request: AuthenticatedRequest) {
    await this.assertSectorAccess(request, dto.sectorId, STOCK_ROLES);
    const item = await this.prisma.item.findFirst({ where: { id: dto.itemId, archivedAt: null } });
    if (!item) throw new NotFoundException('Article introuvable.');
    const result = await this.prisma.$transaction(async (transaction) => {
      const current = await transaction.stockLevel.findUnique({
        where: { itemId_sectorId: { itemId: dto.itemId, sectorId: dto.sectorId } },
        select: { quantity: true },
      });
      const stock = await transaction.stockLevel.upsert({
        where: { itemId_sectorId: { itemId: dto.itemId, sectorId: dto.sectorId } },
        create: { itemId: dto.itemId, sectorId: dto.sectorId, quantity: dto.quantity },
        update: { quantity: { increment: dto.quantity } },
      });
      const movement = await transaction.movement.create({
        data: {
          reference: reference('MVT'),
          kind: MovementKind.ENTRY,
          itemId: dto.itemId,
          sectorId: dto.sectorId,
          actorId: request.auth.userId,
          quantity: dto.quantity,
          delta: dto.quantity,
          note: dto.note?.trim() || null,
        },
      });
      const document = await transaction.document.create({
        data: { reference: reference('BR'), kind: 'RECEIPT', movementId: movement.id },
      });
      await this.auditInTransaction(transaction, request, 'STOCK_ENTRY_RECORDED', 'Movement', movement.id);
      return { stock, movement, document, previousQuantity: current?.quantity ?? null };
    }, { isolationLevel: 'Serializable' });
    await this.stockAlerts.notifyOnLowStock(dto.itemId, dto.sectorId, result.previousQuantity, result.stock.quantity);
    return { stock: result.stock, movement: result.movement, document: result.document };
  }

  async adjustStock(dto: StockAdjustmentDto, request: AuthenticatedRequest) {
    await this.assertSectorAccess(request, dto.sectorId, STOCK_ROLES);
    const item = await this.prisma.item.findFirst({ where: { id: dto.itemId, archivedAt: null } });
    if (!item) throw new NotFoundException('Article introuvable.');
    const result = await this.prisma.$transaction(async (transaction) => {
      const current = await transaction.stockLevel.findUnique({
        where: { itemId_sectorId: { itemId: dto.itemId, sectorId: dto.sectorId } },
      });
      const previous = current?.quantity ?? 0;
      const delta = dto.countedQuantity - previous;
      if (delta === 0) throw new ConflictException('Le comptage ne révèle aucun écart à corriger.');
      const stock = await transaction.stockLevel.upsert({
        where: { itemId_sectorId: { itemId: dto.itemId, sectorId: dto.sectorId } },
        create: { itemId: dto.itemId, sectorId: dto.sectorId, quantity: dto.countedQuantity },
        update: { quantity: dto.countedQuantity },
      });
      const movement = await transaction.movement.create({
        data: {
          reference: reference('INV'),
          kind: MovementKind.ADJUSTMENT,
          itemId: dto.itemId,
          sectorId: dto.sectorId,
          actorId: request.auth.userId,
          quantity: Math.abs(delta),
          delta,
          note: dto.reason.trim(),
        },
      });
      await this.auditInTransaction(transaction, request, 'STOCK_ADJUSTED', 'Movement', movement.id);
      return { stock, movement, previousQuantity: current?.quantity ?? null };
    }, { isolationLevel: 'Serializable' });
    await this.stockAlerts.notifyOnLowStock(dto.itemId, dto.sectorId, result.previousQuantity, result.stock.quantity);
    return { stock: result.stock, movement: result.movement };
  }

  async deleteStockLevel(id: string, request: AuthenticatedRequest) {
    const level = await this.prisma.stockLevel.findUnique({
      where: { id },
      include: { item: true, sector: true },
    });
    if (!level) throw new NotFoundException('Niveau de stock introuvable.');
    await this.assertSectorAccess(request, level.sectorId, STOCK_ROLES);
    const [requests, movements] = await Promise.all([
      this.prisma.stockRequest.count({ where: { itemId: level.itemId, sectorId: level.sectorId } }),
      this.prisma.movement.count({ where: { itemId: level.itemId, sectorId: level.sectorId } }),
    ]);
    if (requests + movements > 0 || level.quantity !== 0) {
      throw new ConflictException('Cette quantité ne peut pas être supprimée tant qu’elle est reliée à des opérations ou qu’elle n’est pas à zéro.');
    }
    await this.prisma.stockLevel.delete({ where: { id } });
    await this.audit(request, 'STOCK_LEVEL_DELETED', 'StockLevel', id);
    return { deleted: true };
  }

  async listRequests(request: AuthenticatedRequest) {
    const where = await this.requestScope(request);
    return this.prisma.stockRequest.findMany({
      where,
      include: {
        item: true,
        sector: { include: { establishment: true } },
        requester: { select: { id: true, name: true, email: true } },
        createdBy: { select: { id: true, name: true } },
        approvedBy: { select: { id: true, name: true } },
        issuedBy: { select: { id: true, name: true } },
      },
      orderBy: { requestedAt: 'desc' },
      take: 500,
    });
  }

  async createRequest(dto: CreateRequestDto, request: AuthenticatedRequest) {
    const role = request.auth.role as Role;
    await this.assertSectorAccess(request, dto.sectorId, [...STOCK_ROLES, Role.USER]);
    const requesterId = dto.requesterId && STOCK_ROLES.includes(role) ? dto.requesterId : request.auth.userId;
    if (dto.requesterId && dto.requesterId !== requesterId) {
      throw new ForbiddenException('Vous ne pouvez pas créer une demande pour cette personne.');
    }
    const sector = await this.prisma.sector.findUnique({
      where: { id: dto.sectorId },
      select: { id: true, establishmentId: true },
    });
    const requester = await this.prisma.user.findFirst({
      where: { id: requesterId, active: true },
      include: { memberships: { where: { establishmentId: sector?.establishmentId } } },
    });
    if (!requester) throw new NotFoundException('Utilisateur introuvable ou inactif.');
    const belongsToSector = requester.memberships.some(
      (membership) => membership.sectorId === dto.sectorId || membership.sectorId === null,
    );
    if (!belongsToSector) throw new ForbiddenException('Le demandeur n’est pas affecté à ce secteur.');
    const item = await this.prisma.item.findFirst({ where: { id: dto.itemId, archivedAt: null } });
    if (!item) throw new NotFoundException('Article introuvable.');
    try {
      return await this.prisma.$transaction(async (transaction) => {
        const stock = await transaction.stockLevel.findUnique({
          where: { itemId_sectorId: { itemId: item.id, sectorId: dto.sectorId } },
          select: { quantity: true },
        });
        const available = stock?.quantity ?? 0;
        if (available < dto.quantity) {
          throw new ConflictException(`Stock insuffisant. Quantité disponible : ${available} ${item.unit}.`);
        }
        const created = await transaction.stockRequest.create({
          data: {
            reference: reference('DEM'),
            requesterId,
            createdById: request.auth.userId,
            itemId: item.id,
            sectorId: dto.sectorId,
            quantity: dto.quantity,
            note: dto.note?.trim() || null,
          },
          include: { item: true, sector: true, requester: { select: { id: true, name: true } } },
        });
        await this.auditInTransaction(transaction, request, 'REQUEST_CREATED', 'StockRequest', created.id);
        return created;
      }, { isolationLevel: 'Serializable' });
    } catch (error) {
      if (this.isTransactionConflict(error)) {
        throw new ConflictException('Le stock a changé pendant la demande. Vérifiez la quantité disponible.');
      }
      throw error;
    }
  }

  async deleteRequest(id: string, request: AuthenticatedRequest) {
    const current = await this.prisma.stockRequest.findUnique({
      where: { id },
      include: { movement: true, document: true },
    });
    if (!current) throw new NotFoundException('Demande introuvable.');
    await this.assertSectorAccess(request, current.sectorId, STOCK_ROLES);
    if (current.status === RequestStatus.PENDING
      || current.status === RequestStatus.REJECTED
      || current.status === RequestStatus.CONTESTED) {
      await this.prisma.stockRequest.delete({ where: { id } });
      await this.audit(request, 'REQUEST_DELETED', 'StockRequest', id);
      return { deleted: true };
    }
    throw new ConflictException('Une demande validée ou remise ne peut pas être supprimée sans annuler son historique.');
  }

  async approveRequest(id: string, request: AuthenticatedRequest) {
    const current = await this.getManageableRequest(id, request);
    if (current.status !== RequestStatus.PENDING) throw new ConflictException('Cette demande n’est plus en attente.');
    if (current.requesterId === request.auth.userId) throw new ForbiddenException('Une demande personnelle doit être traitée par une autre personne.');
    const stock = await this.prisma.stockLevel.findUnique({
      where: { itemId_sectorId: { itemId: current.itemId, sectorId: current.sectorId } },
    });
    if ((stock?.quantity ?? 0) < current.quantity) throw new ConflictException('Stock insuffisant pour accepter cette demande.');
    const updated = await this.prisma.stockRequest.update({
      where: { id },
      data: { status: RequestStatus.APPROVED, approvedAt: new Date(), approvedById: request.auth.userId },
    });
    await this.audit(request, 'REQUEST_APPROVED', 'StockRequest', id);
    return updated;
  }

  async rejectRequest(id: string, dto: RequestDecisionDto, request: AuthenticatedRequest) {
    const current = await this.getManageableRequest(id, request);
    if (current.status !== RequestStatus.PENDING) throw new ConflictException('Cette demande n’est plus en attente.');
    if (current.requesterId === request.auth.userId) throw new ForbiddenException('Une demande personnelle doit être traitée par une autre personne.');
    if (!dto.reason?.trim()) throw new ConflictException('Un motif est obligatoire pour refuser une demande.');
    const updated = await this.prisma.stockRequest.update({
      where: { id },
      data: { status: RequestStatus.REJECTED, refusalReason: dto.reason.trim(), rejectedAt: new Date() },
    });
    await this.audit(request, 'REQUEST_REJECTED', 'StockRequest', id);
    return updated;
  }

  async issueRequest(id: string, request: AuthenticatedRequest) {
    const current = await this.getManageableRequest(id, request);
    if (current.status !== RequestStatus.APPROVED) throw new ConflictException('La demande doit être acceptée avant la remise.');
    if (current.requesterId === request.auth.userId) throw new ForbiddenException('Une autre personne doit valider votre propre retrait.');
    const result = await this.prisma.$transaction(async (transaction) => {
      const previousStock = await transaction.stockLevel.findUnique({
        where: { itemId_sectorId: { itemId: current.itemId, sectorId: current.sectorId } },
        select: { quantity: true },
      });
      const debited = await transaction.stockLevel.updateMany({
        where: {
          itemId: current.itemId,
          sectorId: current.sectorId,
          quantity: { gte: current.quantity },
        },
        data: { quantity: { decrement: current.quantity } },
      });
      if (debited.count !== 1) throw new ConflictException('Le stock disponible a changé. Vérifiez à nouveau la quantité.');
      const movement = await transaction.movement.create({
        data: {
          reference: reference('MVT'),
          kind: MovementKind.ISSUE,
          itemId: current.itemId,
          sectorId: current.sectorId,
          actorId: request.auth.userId,
          requestId: current.id,
          quantity: current.quantity,
          delta: -current.quantity,
          note: `Remise ${current.reference}`,
        },
      });
      const document = await transaction.document.create({
        data: { reference: reference('DR'), kind: 'DISCHARGE', requestId: current.id, movementId: movement.id },
      });
      const updated = await transaction.stockRequest.update({
        where: { id },
        data: {
          status: RequestStatus.AWAITING_SIGNATURE,
          issuedAt: new Date(),
          issuedById: request.auth.userId,
        },
      });
      await this.auditInTransaction(transaction, request, 'REQUEST_ISSUED', 'StockRequest', id);
      return {
        request: updated,
        movement,
        document,
        previousQuantity: previousStock?.quantity ?? 0,
        currentQuantity: (previousStock?.quantity ?? 0) - current.quantity,
      };
    }, { isolationLevel: 'Serializable' });
    await this.stockAlerts.notifyOnLowStock(
      current.itemId,
      current.sectorId,
      result.previousQuantity,
      result.currentQuantity,
    );
    return { request: result.request, movement: result.movement, document: result.document };
  }

  async confirmRequest(id: string, request: AuthenticatedRequest) {
    const current = await this.prisma.stockRequest.findFirst({
      where: { id, requesterId: request.auth.userId, status: RequestStatus.AWAITING_SIGNATURE },
    });
    if (!current) throw new NotFoundException('Demande en attente de confirmation introuvable.');
    const updated = await this.prisma.stockRequest.update({
      where: { id },
      data: { status: RequestStatus.COMPLETED, confirmedAt: new Date() },
    });
    await this.audit(request, 'REQUEST_CONFIRMED', 'StockRequest', id);
    return updated;
  }

  async contestRequest(id: string, dto: RequestDecisionDto, request: AuthenticatedRequest) {
    const current = await this.prisma.stockRequest.findFirst({
      where: { id, requesterId: request.auth.userId, status: RequestStatus.AWAITING_SIGNATURE },
    });
    if (!current) throw new NotFoundException('Demande en attente de contestation introuvable.');
    if (!dto.reason?.trim()) throw new ConflictException('Un motif est obligatoire pour contester une remise.');
    const updated = await this.prisma.stockRequest.update({
      where: { id },
      data: { status: RequestStatus.CONTESTED, contestedAt: new Date(), note: dto.reason.trim() },
    });
    await this.audit(request, 'REQUEST_CONTESTED', 'StockRequest', id);
    return updated;
  }

  async correctStockEntry(id: string, dto: CorrectReceiptDto, request: AuthenticatedRequest) {
    const original = await this.prisma.movement.findUnique({
      where: { id },
      include: { corrections: { select: { delta: true } } },
    });
    if (!original) throw new NotFoundException('Réception introuvable.');
    await this.assertSectorAccess(request, original.sectorId, STOCK_ROLES);
    if (original.kind !== MovementKind.ENTRY || original.correctionOfId) {
      throw new ConflictException('Seules les réceptions initiales peuvent être corrigées.');
    }

    const currentQuantity = original.quantity + original.corrections.reduce((sum, correction) => sum + correction.delta, 0);
    const delta = dto.quantity - currentQuantity;
    if (delta === 0) throw new ConflictException('La nouvelle quantité est identique à la quantité enregistrée.');
    const result = await this.prisma.$transaction(async (transaction) => {
        const currentStock = await transaction.stockLevel.findUnique({
          where: { itemId_sectorId: { itemId: original.itemId, sectorId: original.sectorId } },
          select: { quantity: true },
        });
        if (!currentStock) throw new NotFoundException('Niveau de stock introuvable.');
        const previousStock = currentStock.quantity;
        const updatedStock = await transaction.stockLevel.updateMany({
          where: {
            itemId: original.itemId,
            sectorId: original.sectorId,
            ...(delta < 0 ? { quantity: { gte: -delta } } : {}),
          },
          data: { quantity: { increment: delta } },
        });
        if (updatedStock.count !== 1) {
          throw new ConflictException('Cette correction ferait passer le stock disponible sous zéro.');
        }
        const correction = await transaction.movement.create({
          data: {
            reference: reference('COR'),
            kind: MovementKind.ADJUSTMENT,
            itemId: original.itemId,
            sectorId: original.sectorId,
            actorId: request.auth.userId,
            quantity: Math.abs(delta),
            delta,
            note: `${dto.quantity === 0 ? 'Annulation' : 'Correction'} de la réception ${original.reference} : ${currentQuantity} → ${dto.quantity}.`,
            correctionOfId: original.id,
          },
        });
        await this.auditInTransaction(
          transaction,
          request,
          dto.quantity === 0 ? 'STOCK_ENTRY_CANCELLED' : 'STOCK_ENTRY_CORRECTED',
          'Movement',
          original.id,
          { previousQuantity: currentQuantity, newQuantity: dto.quantity, adjustment: delta },
        );
        return { correction, previousStock, currentStock: previousStock + delta };
    }, { isolationLevel: 'Serializable' }).catch((error: unknown) => {
      if (this.isTransactionConflict(error)) {
        throw new ConflictException('Le stock a changé pendant la correction. Vérifiez à nouveau la quantité.');
      }
      throw error;
    });
    await this.stockAlerts.notifyOnLowStock(
      original.itemId,
      original.sectorId,
      result.previousStock,
      result.currentStock,
    );
    return result.correction;
  }

  async listMovements(request: AuthenticatedRequest) {
    const sectorIds = await this.accessibleSectorIds(request);
    return this.prisma.movement.findMany({
      where: { sectorId: { in: sectorIds } },
      include: {
        item: true,
        sector: { include: { establishment: true } },
        actor: { select: { id: true, name: true } },
        request: { select: { id: true, reference: true, status: true } },
        document: true,
        corrections: { select: { delta: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
  }

  async deleteMovement(id: string, request: AuthenticatedRequest) {
    const movement = await this.prisma.movement.findUnique({
      where: { id },
      include: {
        document: true,
        request: true,
        corrections: { select: { id: true } },
      },
    });
    if (!movement) throw new NotFoundException('Mouvement introuvable.');
    await this.assertSectorAccess(request, movement.sectorId, STOCK_ROLES);
    if (movement.document
      || movement.request
      || movement.corrections.length > 0
      || movement.kind !== MovementKind.ADJUSTMENT) {
      throw new ConflictException('Ce mouvement fait partie d’une opération traçable et ne peut pas être supprimé. Utilisez une correction.');
    }
    await this.prisma.movement.delete({ where: { id } });
    await this.audit(request, 'MOVEMENT_DELETED', 'Movement', id);
    return { deleted: true };
  }

  async listDocuments(request: AuthenticatedRequest) {
    const sectorIds = await this.accessibleSectorIds(request);
    const where = request.auth.role === Role.USER
      ? { kind: 'DISCHARGE' as const, request: { requesterId: request.auth.userId } }
      : {
        OR: [
          { movement: { sectorId: { in: sectorIds } } },
          { request: { sectorId: { in: sectorIds } } },
        ],
      };
    return this.prisma.document.findMany({
      where,
      include: {
        movement: {
          include: {
            item: true,
            sector: { include: { establishment: true } },
            actor: { select: { name: true } },
          },
        },
        request: {
          include: {
            item: true,
            sector: { include: { establishment: true } },
            requester: { select: { name: true } },
            issuedBy: { select: { name: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
  }

  async deleteDocument(id: string, request: AuthenticatedRequest) {
    const document = await this.prisma.document.findUnique({
      where: { id },
      include: {
        movement: { select: { sectorId: true } },
        request: { select: { sectorId: true } },
      },
    });
    if (!document) throw new NotFoundException('Document introuvable.');
    const sectorId = document.movement?.sectorId ?? document.request?.sectorId;
    if (sectorId) await this.assertSectorAccess(request, sectorId, STOCK_ROLES);
    await this.prisma.document.delete({ where: { id } });
    await this.audit(request, 'DOCUMENT_DELETED', 'Document', id);
    return { deleted: true };
  }

  async report(month: string, request: AuthenticatedRequest) {
    if (!/^\d{4}-\d{2}$/.test(month) || Number(month.slice(5, 7)) < 1 || Number(month.slice(5, 7)) > 12) {
      throw new ConflictException('Mois invalide. Utilisez le format AAAA-MM.');
    }
    const sectorIds = await this.accessibleSectorIds(request);
    const start = new Date(`${month}-01T00:00:00.000Z`);
    const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
    const movements = await this.prisma.movement.findMany({
      where: { sectorId: { in: sectorIds }, createdAt: { gte: start, lt: end } },
      include: { item: true, sector: { include: { establishment: true } }, actor: { select: { name: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return { month, movements };
  }

  async exportReportExcel(month: string, request: AuthenticatedRequest): Promise<Buffer> {
    const { movements } = await this.report(month, request);
    const entries = movements.filter((movement) => movement.kind === MovementKind.ENTRY).reduce((sum, movement) => sum + movement.quantity, 0);
    const issues = movements.filter((movement) => movement.kind === MovementKind.ISSUE).reduce((sum, movement) => sum + movement.quantity, 0);
    const adjustments = movements.filter((movement) => movement.kind === MovementKind.ADJUSTMENT).reduce((sum, movement) => sum + movement.delta, 0);
    const escape = (value: string | number) => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
    const max = Math.max(1, entries, issues, Math.abs(adjustments));
    const bars = [
      ['Entrées', entries, Math.round(entries / max * 28)],
      ['Sorties', issues, Math.round(issues / max * 28)],
      ['Ajustements', Math.abs(adjustments), Math.round(Math.abs(adjustments) / max * 28)],
    ];
    const summaryRows = [
      ['Période', month, 'Mois couvert par le rapport'],
      ['Entrées enregistrées', entries, 'Quantités réceptionnées pendant la période'],
      ['Sorties enregistrées', issues, 'Quantités remises aux bénéficiaires'],
      ['Écart d’inventaire', adjustments, 'Somme des ajustements enregistrés'],
      ['Nombre de mouvements', movements.length, 'Nombre total d’opérations listées'],
    ];
    const detailRows = movements.map((movement) =>
      `<Row>
        <Cell><Data ss:Type="String">${escape(movement.createdAt.toISOString().slice(0, 10))}</Data></Cell>
        <Cell><Data ss:Type="String">${escape(movement.reference)}</Data></Cell>
        <Cell><Data ss:Type="String">${escape(movement.kind)}</Data></Cell>
        <Cell><Data ss:Type="String">${escape(movement.item.name)}</Data></Cell>
        <Cell><Data ss:Type="String">${escape(movement.sector.establishment?.name ?? '')}</Data></Cell>
        <Cell><Data ss:Type="String">${escape(movement.sector.name)}</Data></Cell>
        <Cell><Data ss:Type="Number">${movement.quantity}</Data></Cell>
        <Cell><Data ss:Type="Number">${movement.delta}</Data></Cell>
        <Cell><Data ss:Type="String">${escape(movement.actor.name)}</Data></Cell>
        <Cell><Data ss:Type="String">${escape(movement.note ?? '')}</Data></Cell>
      </Row>`,
    ).join('');
    const histogramRows = bars.map(([label, value, length]) =>
      `<Row><Cell><Data ss:Type="String">${escape(String(label))}</Data></Cell><Cell><Data ss:Type="Number">${value}</Data></Cell><Cell><Data ss:Type="String">${'■'.repeat(Number(length))}</Data></Cell></Row>`,
    ).join('');
    const xml = `<?xml version="1.0"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:x="urn:schemas-microsoft-com:office:excel" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
  <Styles><Style ss:ID="Header"><Font ss:Bold="1" ss:Color="#FFFFFF"/><Interior ss:Color="#173D6B" ss:Pattern="Solid"/><Alignment ss:Vertical="Center"/></Style><Style ss:ID="Title"><Font ss:Bold="1" ss:Size="14" ss:Color="#173D6B"/></Style></Styles>
  <Worksheet ss:Name="Synthèse"><Table>
    <Row ss:StyleID="Header"><Cell><Data ss:Type="String">Indicateur</Data></Cell><Cell><Data ss:Type="String">Valeur</Data></Cell><Cell><Data ss:Type="String">Explication</Data></Cell></Row>
    ${summaryRows.map((row) => `<Row><Cell><Data ss:Type="String">${escape(row[0])}</Data></Cell><Cell><Data ss:Type="${typeof row[1] === 'number' ? 'Number' : 'String'}">${escape(String(row[1]))}</Data></Cell><Cell><Data ss:Type="String">${escape(String(row[2]))}</Data></Cell></Row>`).join('')}
  </Table></Worksheet>
  <Worksheet ss:Name="Histogramme"><Table>
    <Row ss:StyleID="Header"><Cell><Data ss:Type="String">Indicateur</Data></Cell><Cell><Data ss:Type="String">Quantité</Data></Cell><Cell><Data ss:Type="String">Niveau</Data></Cell></Row>
    ${histogramRows}
  </Table></Worksheet>
  <Worksheet ss:Name="Mouvements"><Table>
    <Row ss:StyleID="Header"><Cell><Data ss:Type="String">Date</Data></Cell><Cell><Data ss:Type="String">Référence</Data></Cell><Cell><Data ss:Type="String">Type</Data></Cell><Cell><Data ss:Type="String">Article</Data></Cell><Cell><Data ss:Type="String">Établissement</Data></Cell><Cell><Data ss:Type="String">Secteur</Data></Cell><Cell><Data ss:Type="String">Quantité</Data></Cell><Cell><Data ss:Type="String">Variation</Data></Cell><Cell><Data ss:Type="String">Acteur</Data></Cell><Cell><Data ss:Type="String">Motif</Data></Cell></Row>
    ${detailRows}
  </Table></Worksheet>
</Workbook>`;
    return Buffer.from(xml, 'utf8');
  }

  async exportReportPdf(month: string, request: AuthenticatedRequest): Promise<Buffer> {
    const { movements } = await this.report(month, request);
    const entries = movements.filter((movement) => movement.kind === MovementKind.ENTRY).reduce((sum, movement) => sum + movement.quantity, 0);
    const issues = movements.filter((movement) => movement.kind === MovementKind.ISSUE).reduce((sum, movement) => sum + movement.quantity, 0);
    const adjustments = movements.filter((movement) => movement.kind === MovementKind.ADJUSTMENT).reduce((sum, movement) => sum + movement.delta, 0);

    const doc = new PDFDocument({ size: 'A4', margin: 40, info: { Title: `Rapport ASPT ${month}`, Author: 'ASPT' } });
    const chunks: Buffer[] = [];
    const result = new Promise<Buffer>((resolve, reject) => {
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);
    });

    doc.rect(0, 0, doc.page.width, 78).fill('#173d6b');
    doc.fillColor('#ffffff').fontSize(20).text('ASPT', 40, 28);
    doc.fontSize(10).text('GESTION DE STOCK', 40, 52);
    doc.fontSize(9).fillColor('#dbe7f0').text(`Rapport mensuel — ${month}`, 350, 52, { align: 'right', width: 205 });

    doc.moveDown(3);
    doc.fillColor('#173d6b').fontSize(16).text('Synthèse du mois');
    doc.moveDown(0.5);
    doc.fontSize(10).fillColor('#52616a');
    doc.text(`Entrées : ${entries} quantité(s) reçue(s).`);
    doc.text(`Sorties : ${issues} quantité(s) remise(s).`);
    doc.text(`Écart d’inventaire : ${adjustments > 0 ? '+' : ''}${adjustments}.`);
    doc.moveDown(1);

    const max = Math.max(1, entries, issues, Math.abs(adjustments));
    const chartRows = [
      { label: 'Entrées', value: entries, color: '#70a982' },
      { label: 'Sorties', value: issues, color: '#235d92' },
      { label: 'Ajustements', value: Math.abs(adjustments), color: '#f3bc54' },
    ];
    doc.fillColor('#173d6b').fontSize(13).text('Histogramme des mouvements');
    doc.moveDown(0.5);
    chartRows.forEach((row, index) => {
      const y = doc.y + index * 28;
      doc.fillColor('#52616a').fontSize(9).text(row.label, 40, y, { width: 85 });
      doc.rect(125, y + 2, 320 * (row.value / max), 14).fill(row.color);
      doc.fillColor('#17211d').text(String(row.value), 452, y, { width: 50, align: 'right' });
    });
    doc.moveDown(4);

    doc.fillColor('#173d6b').fontSize(13).text('Explication');
    doc.moveDown(0.4);
    doc.fillColor('#52616a').fontSize(9).text(
      entries >= issues
        ? `Les entrées (${entries}) dépassent les sorties (${issues}) pour la période. Vérifiez néanmoins les écarts d’inventaire et les niveaux restants.`
        : `Les sorties (${issues}) dépassent les entrées (${entries}) pour la période. Un réapprovisionnement peut être nécessaire.`,
    );
    doc.moveDown(1);

    doc.fillColor('#173d6b').fontSize(13).text('Détail des mouvements');
    doc.moveDown(0.5);
    if (movements.length === 0) {
      doc.fillColor('#78858f').fontSize(9).text('Aucun mouvement enregistré pour cette période.');
    } else {
      movements.slice(0, 18).forEach((movement) => {
        if (doc.y > 760) doc.addPage();
        doc.fillColor('#17211d').fontSize(8).text(
          `${movement.createdAt.toISOString().slice(0, 10)} | ${movement.reference} | ${movement.kind} | ${movement.item.name} | ${movement.quantity} | ${movement.delta > 0 ? '+' : ''}${movement.delta} | ${movement.sector.name}`,
          { width: 515 },
        );
      });
      if (movements.length > 18) doc.moveDown().fillColor('#78858f').text(`… ${movements.length - 18} mouvement(s) supplémentaire(s). Utilisez le fichier Excel pour la liste complète.`);
    }

    doc.end();
    return result;
  }

  async resetSystem(dto: ResetSystemDto, request: AuthenticatedRequest) {
    if (request.auth.role !== Role.SUPER_ADMIN) throw new ForbiddenException();
    const superAdmin = await this.prisma.user.findUnique({
      where: { id: request.auth.userId },
      select: { id: true, role: true, passwordHash: true, active: true, deletedAt: true },
    });
    if (!superAdmin
      || superAdmin.role !== Role.SUPER_ADMIN
      || !superAdmin.active
      || superAdmin.deletedAt) {
      throw new UnauthorizedException('Compte super administrateur invalide.');
    }
    if (!(await argon2.verify(superAdmin.passwordHash, dto.password))) {
      throw new UnauthorizedException('Mot de passe super administrateur incorrect.');
    }

    await this.prisma.$transaction(async (transaction) => {
      await transaction.document.deleteMany({});
      await transaction.movement.deleteMany({});
      await transaction.stockRequest.deleteMany({});
      await transaction.stockLevel.deleteMany({});
      await transaction.stockAlertRecipient.deleteMany({});
      await transaction.passwordResetToken.deleteMany({});
      await transaction.twoFactorChallenge.deleteMany({});
      await transaction.loginAttempt.deleteMany({});
      await transaction.authSession.deleteMany({ where: { userId: { not: superAdmin.id } } });
      await transaction.userMembership.deleteMany({ where: { userId: { not: superAdmin.id } } });
      await transaction.auditLog.deleteMany({});
      await transaction.item.deleteMany({});
      await transaction.sector.deleteMany({});
      await transaction.establishment.deleteMany({});
      await transaction.user.deleteMany({ where: { id: { not: superAdmin.id } } });
      await transaction.alertSettings.update({
        where: { id: 1 },
        data: { dailyReminderTime: '08:00' },
      });
      await transaction.auditLog.create({
        data: {
          actorId: superAdmin.id,
          action: 'SYSTEM_RESET_COMPLETED',
          entity: 'System',
          entityId: '1',
          ipAddress: request.ip,
          userAgent: typeof request.get === 'function' ? request.get('user-agent') ?? null : null,
        },
      });
    }, { isolationLevel: 'Serializable' });

    return { reset: true };
  }

  async listAudit(request: AuthenticatedRequest) {
    if (!ADMIN_ROLES.includes(request.auth.role as Role)) throw new ForbiddenException();
    return this.prisma.auditLog.findMany({
      include: { actor: { select: { name: true, email: true } } },
      orderBy: { createdAt: 'desc' },
      take: 500,
    });
  }

  private async accessibleSectorIds(request: AuthenticatedRequest): Promise<string[]> {
    if (ADMIN_ROLES.includes(request.auth.role as Role)) {
      const sectors = await this.prisma.sector.findMany({
        where: { archivedAt: null, establishment: { archivedAt: null } },
        select: { id: true },
      });
      return sectors.map((sector) => sector.id);
    }
    const memberships = await this.prisma.userMembership.findMany({
      where: { userId: request.auth.userId },
      select: { sectorId: true, establishmentId: true },
    });
    const explicit = memberships.flatMap((membership) => membership.sectorId ? [membership.sectorId] : []);
    const establishmentIds = memberships.filter((membership) => !membership.sectorId).map((membership) => membership.establishmentId);
    const scoped = establishmentIds.length
      ? await this.prisma.sector.findMany({
        where: { establishmentId: { in: establishmentIds }, archivedAt: null, establishment: { archivedAt: null } },
        select: { id: true },
      })
      : [];
    return [...new Set([...explicit, ...scoped.map((sector) => sector.id)])];
  }

  private async assertSectorAccess(
    request: AuthenticatedRequest,
    sectorId: string,
    allowedRoles: Role[],
  ): Promise<void> {
    const role = request.auth.role as Role;
    if (!allowedRoles.includes(role)) throw new ForbiddenException();
    const sector = await this.prisma.sector.findFirst({
      where: { id: sectorId, archivedAt: null, establishment: { archivedAt: null } },
      select: { id: true },
    });
    if (!sector) throw new NotFoundException('Secteur introuvable.');
    if (ADMIN_ROLES.includes(role)) return;
    const accessible = await this.accessibleSectorIds(request);
    if (!accessible.includes(sectorId)) throw new ForbiddenException('Accès à ce secteur non autorisé.');
  }

  private async requestScope(request: AuthenticatedRequest) {
    if (ADMIN_ROLES.includes(request.auth.role as Role)) return {};
    if (request.auth.role === Role.STOCK_MANAGER) {
      return { sectorId: { in: await this.accessibleSectorIds(request) } };
    }
    return { requesterId: request.auth.userId };
  }

  private async getManageableRequest(id: string, request: AuthenticatedRequest) {
    const current = await this.prisma.stockRequest.findUnique({ where: { id } });
    if (!current) throw new NotFoundException('Demande introuvable.');
    await this.assertSectorAccess(request, current.sectorId, STOCK_ROLES);
    return current;
  }

  private async audit(
    request: AuthenticatedRequest,
    action: string,
    entity: string,
    entityId: string,
  ): Promise<void> {
    await this.prisma.auditLog.create({
      data: {
        actorId: request.auth.userId,
        action,
        entity,
        entityId,
        ipAddress: request.ip,
        userAgent: request.get('user-agent')?.slice(0, 512),
      },
    });
  }

  private async auditInTransaction(
    transaction: Prisma.TransactionClient,
    request: AuthenticatedRequest,
    action: string,
    entity: string,
    entityId: string,
    details?: Prisma.InputJsonValue,
  ): Promise<void> {
    await transaction.auditLog.create({
      data: {
        actorId: request.auth.userId,
        action,
        entity,
        entityId,
        ...(details ? { details } : {}),
        ipAddress: request.ip,
        userAgent: request.get('user-agent')?.slice(0, 512),
      },
    });
  }

  private isUniqueViolation(error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002';
  }

  private isRecordNotFound(error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2025';
  }

  private isTransactionConflict(error: unknown): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2034';
  }
}
