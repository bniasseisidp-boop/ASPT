import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Role, ChallengePurpose } from './generated/prisma/client.js';
import { authenticator } from 'otplib';
import * as argon2 from 'argon2';
import type { Request, Response } from 'express';
import { randomBytes } from 'node:crypto';
import { PrismaService } from './prisma.service.js';
import { createOpaqueToken, decryptSecret, encryptSecret, hashToken, safeEqual } from './security.js';
import type { BootstrapDto, LoginDto, VerifyTwoFactorDto } from './auth.dto.js';
import type { ForgotPasswordDto, ResetPasswordDto, ChangePasswordDto } from './auth.dto.js';
import { MailService } from './mail.service.js';

const SESSION_COOKIE = 'aspt_session';
const CSRF_COOKIE = 'aspt_csrf';
const SESSION_COOKIE_OPTIONS = {
  httpOnly: true,
  sameSite: 'strict' as const,
  secure: process.env.NODE_ENV === 'production',
  path: '/',
};
const CSRF_COOKIE_OPTIONS = {
  httpOnly: false,
  sameSite: 'strict' as const,
  secure: process.env.NODE_ENV === 'production',
  path: '/',
};

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly mail: MailService,
  ) {}

  async csrf(response: Response): Promise<{ csrfToken: string }> {
    const csrfToken = createOpaqueToken();
    response.cookie(CSRF_COOKIE, csrfToken, CSRF_COOKIE_OPTIONS);
    return { csrfToken };
  }

  async bootstrapStatus(): Promise<{ required: boolean }> {
    const [users, state] = await Promise.all([
      this.prisma.user.count(),
      this.prisma.bootstrapState.findUnique({ where: { id: 1 } }),
    ]);
    return { required: users === 0 && state?.completed === false };
  }

  async bootstrap(dto: BootstrapDto, request: Request): Promise<unknown> {
    const expectedToken = this.config.getOrThrow<string>('BOOTSTRAP_TOKEN');
    if (!safeEqual(dto.bootstrapToken, expectedToken)) {
      await this.audit(null, 'BOOTSTRAP_REJECTED', 'User', null, request);
      throw new UnauthorizedException('Initialisation refusée.');
    }

    const email = dto.email.trim().toLowerCase();
    const secret = authenticator.generateSecret();
    const secretKey = this.config.getOrThrow<string>('APP_ENCRYPTION_KEY');
    const passwordHash = await argon2.hash(dto.password, {
      type: argon2.argon2id,
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });
    const challengeToken = createOpaqueToken();
    const expiresAt = new Date(Date.now() + 10 * 60_000);

    try {
      const user = await this.prisma.$transaction(async (transaction) => {
        const claimed = await transaction.bootstrapState.updateMany({
          where: { id: 1, completed: false },
          data: { completed: true },
        });
        if (claimed.count !== 1 || (await transaction.user.count()) !== 0) {
          throw new UnauthorizedException('L’initialisation du compte principal est déjà terminée.');
        }
        const created = await transaction.user.create({
          data: {
            email,
            name: dto.name.trim(),
            passwordHash,
            role: Role.SUPER_ADMIN,
            active: true,
            totpSecretEncrypted: encryptSecret(secret, secretKey),
          },
        });
        await transaction.twoFactorChallenge.create({
          data: {
            tokenHash: hashToken(challengeToken),
            userId: created.id,
            purpose: ChallengePurpose.BOOTSTRAP,
            expiresAt,
          },
        });
        await transaction.auditLog.create({
          data: {
            actorId: created.id,
            action: 'BOOTSTRAP_STARTED',
            entity: 'User',
            entityId: created.id,
            ipAddress: this.ip(request),
            userAgent: this.userAgent(request),
          },
        });
        return created;
      });

      return this.challengeResponse(user, secret, challengeToken, true);
    } catch (error) {
      if (error instanceof UnauthorizedException) throw error;
      this.logger.error('Administrator bootstrap failed.');
      throw error;
    }
  }

  async login(dto: LoginDto, request: Request): Promise<unknown> {
    const email = dto.email.trim().toLowerCase();
    const ipAddress = this.ip(request);
    const recentFailures = await this.prisma.loginAttempt.count({
      where: {
        normalizedEmail: email,
        ipAddress,
        succeeded: false,
        createdAt: { gte: new Date(Date.now() - 15 * 60_000) },
      },
    });
    if (recentFailures >= 8) {
      throw new HttpException('Trop de tentatives. Réessayez plus tard.', HttpStatus.TOO_MANY_REQUESTS);
    }

    const user = await this.prisma.user.findUnique({ where: { email } });
    const blocked = user?.lockedUntil && user.lockedUntil > new Date();
    const verified = user && user.active && !blocked
      ? await argon2.verify(user.passwordHash, dto.password)
      : false;
    if (!verified || !user) {
      await this.recordLoginFailure(user?.id ?? null, email, request);
      throw new UnauthorizedException('Identifiants incorrects ou compte indisponible.');
    }

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: user.id },
        data: { failedLoginCount: 0, lockedUntil: null },
      }),
      this.prisma.loginAttempt.create({
        data: { normalizedEmail: email, ipAddress, succeeded: true },
      }),
    ]);

    const key = this.config.getOrThrow<string>('APP_ENCRYPTION_KEY');
    const secret = user.totpSecretEncrypted
      ? decryptSecret(user.totpSecretEncrypted, key)
      : authenticator.generateSecret();
    if (!user.totpSecretEncrypted) {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { totpSecretEncrypted: encryptSecret(secret, key) },
      });
    }

    const challengeToken = createOpaqueToken();
    await this.prisma.twoFactorChallenge.create({
      data: {
        tokenHash: hashToken(challengeToken),
        userId: user.id,
        purpose: ChallengePurpose.LOGIN,
        expiresAt: new Date(Date.now() + 5 * 60_000),
      },
    });
    return this.challengeResponse(
      user,
      secret,
      challengeToken,
      !user.totpEnabled,
      user.mustChangePassword,
    );
  }

  async verifyTwoFactor(
    dto: VerifyTwoFactorDto,
    request: Request,
    response: Response,
  ): Promise<{ user: unknown }> {
    const tokenHash = hashToken(dto.challengeToken);
    const challenge = await this.prisma.twoFactorChallenge.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
    if (!challenge || challenge.expiresAt <= new Date() || challenge.attempts >= 5) {
      if (challenge) {
        await this.prisma.twoFactorChallenge.delete({ where: { id: challenge.id } });
      }
      throw new UnauthorizedException('Code invalide ou expiré. Recommencez la connexion.');
    }

    const encryptedSecret = challenge.user.totpSecretEncrypted;
    if (!encryptedSecret) throw new UnauthorizedException('Configuration du second facteur requise.');
    const secret = decryptSecret(
      encryptedSecret,
      this.config.getOrThrow<string>('APP_ENCRYPTION_KEY'),
    );
    if (!authenticator.check(dto.code, secret)) {
      const attempts = challenge.attempts + 1;
      if (attempts >= 5) {
        await this.prisma.twoFactorChallenge.delete({ where: { id: challenge.id } });
      } else {
        await this.prisma.twoFactorChallenge.update({
          where: { id: challenge.id },
          data: { attempts: attempts },
        });
      }
      await this.audit(challenge.userId, 'MFA_REJECTED', 'AuthSession', null, request);
      throw new UnauthorizedException(
        attempts >= 5
          ? 'Nombre maximum de tentatives atteint. Recommencez la connexion.'
          : 'Code de vérification incorrect.',
      );
    }

    const csrfToken = request.cookies?.[CSRF_COOKIE];
    if (!csrfToken) throw new UnauthorizedException('Actualisez la page et réessayez.');
    const sessionToken = createOpaqueToken();
    const ttlHours = Number(this.config.getOrThrow<string>('SESSION_TTL_HOURS'));
    const expiresAt = new Date(Date.now() + ttlHours * 60 * 60_000);
    const result = await this.prisma.$transaction(async (transaction) => {
      const removed = await transaction.twoFactorChallenge.deleteMany({
        where: { id: challenge.id, attempts: { lt: 5 }, expiresAt: { gt: new Date() } },
      });
      if (removed.count !== 1) throw new UnauthorizedException('Code invalide ou expiré.');
      const user = await transaction.user.update({
        where: { id: challenge.userId },
        data: { totpEnabled: true, failedLoginCount: 0, lockedUntil: null },
        select: {
          id: true,
          email: true,
          name: true,
          role: true,
          mustChangePassword: true,
          memberships: { include: { establishment: true, sector: true } },
        },
      });
      await transaction.authSession.create({
        data: {
          tokenHash: hashToken(sessionToken),
          csrfHash: hashToken(csrfToken),
          userId: challenge.userId,
          expiresAt,
          ipAddress: this.ip(request),
          userAgent: this.userAgent(request),
        },
      });
      await transaction.auditLog.create({
        data: {
          actorId: challenge.userId,
          action: 'LOGIN_SUCCEEDED',
          entity: 'AuthSession',
          entityId: challenge.id,
          ipAddress: this.ip(request),
          userAgent: this.userAgent(request),
        },
      });
      return user;
    });

    response.cookie(SESSION_COOKIE, sessionToken, {
      ...SESSION_COOKIE_OPTIONS,
      maxAge: ttlHours * 60 * 60_000,
    });
    return { user: result };
  }

  async currentUser(userId: string): Promise<unknown> {
    return this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        name: true,
        role: true,
        memberships: { include: { establishment: true, sector: true } },
      },
    });
  }

  async logout(sessionId: string, response: Response): Promise<{ success: true }> {
    await this.prisma.authSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    response.clearCookie(SESSION_COOKIE, { ...SESSION_COOKIE_OPTIONS, maxAge: undefined });
    return { success: true };
  }

  async forgotPassword(email: string): Promise<{ sent: true }> {
    const normalizedEmail = email.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: { id: true, email: true, active: true, totpSecretEncrypted: true },
    });
    if (user?.active) {
      const token = randomBytes(32).toString('base64url');
      await this.prisma.passwordResetToken.deleteMany({
        where: { userId: user.id, usedAt: null },
      });
      await this.prisma.passwordResetToken.create({
        data: {
          tokenHash: hashToken(token),
          userId: user.id,
          expiresAt: new Date(Date.now() + 30 * 60_000),
        },
      });
      const appOrigin = this.config.get<string>('APP_ORIGIN') ?? '';
      if (appOrigin) {
        const link = `${appOrigin}/reset-password?token=${encodeURIComponent(token)}`;
        const html = `
          <div style="font-family:Arial,sans-serif;background:#edf3f7;padding:32px;color:#17211d">
            <div style="max-width:580px;margin:auto;background:#fff;border-radius:14px;padding:30px;border:1px solid #dde7ee">
              <img src="${appOrigin}/logo-aspt.png" alt="ASPT" style="height:58px" />
              <h1 style="font-size:24px;color:#173d6b;margin:20px 0 10px">Réinitialisation sécurisée</h1>
              <p>Vous avez demandé à changer le mot de passe de votre compte ASPT.</p>
              <p>Vous devrez confirmer votre identité avec le code à 6 chiffres de votre application d’authentification.</p>
              <p style="margin:24px 0"><a href="${link}" style="display:inline-block;padding:14px 22px;background:#235d92;color:#fff;text-decoration:none;border-radius:8px;font-weight:700">Choisir un nouveau mot de passe</a></p>
              <p style="font-size:12px;color:#78858f">Ce lien est personnel, expire dans 30 minutes et ne peut être utilisé qu’une fois. Si vous n’avez pas demandé cette modification, ignorez cet email.</p>
            </div>
          </div>`;
        try {
          await this.mail.sendHtml([user.email], 'Réinitialisation de votre mot de passe ASPT', html);
        } catch {
          this.logger.warn(`Password reset email could not be sent for user ${user.id}.`);
        }
      }
    }
    return { sent: true };
  }

  async resetPassword(dto: ResetPasswordDto): Promise<{ success: true }> {
    const tokenHash = hashToken(dto.token);
    const reset = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
    if (
      !reset
      || reset.usedAt
      || reset.expiresAt <= new Date()
      || reset.attempts >= 5
      || !reset.user.active
    ) {
      throw new UnauthorizedException('Lien invalide, expiré ou déjà utilisé.');
    }
    if (!reset.user.totpSecretEncrypted) {
      throw new UnauthorizedException('Configurez d’abord la double authentification.');
    }
    const secret = decryptSecret(
      reset.user.totpSecretEncrypted,
      this.config.getOrThrow<string>('APP_ENCRYPTION_KEY'),
    );
    if (!authenticator.check(dto.code, secret)) {
      await this.prisma.passwordResetToken.update({
        where: { id: reset.id },
        data: { attempts: { increment: 1 } },
      });
      throw new UnauthorizedException('Code d’authentification incorrect.');
    }
    const passwordHash = await argon2.hash(dto.password, {
      type: argon2.argon2id,
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: reset.userId },
        data: { passwordHash, mustChangePassword: false, failedLoginCount: 0, lockedUntil: null },
      }),
      this.prisma.passwordResetToken.update({
        where: { id: reset.id },
        data: { usedAt: new Date() },
      }),
      this.prisma.authSession.updateMany({
        where: { userId: reset.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);
    return { success: true };
  }

  async changePassword(
    userId: string,
    sessionId: string,
    dto: ChangePasswordDto,
  ): Promise<{ success: true }> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { passwordHash: true, mustChangePassword: true },
    });
    if (!user || !(await argon2.verify(user.passwordHash, dto.currentPassword))) {
      throw new UnauthorizedException('Mot de passe actuel incorrect.');
    }
    if (dto.newPassword === dto.currentPassword) {
      throw new UnauthorizedException('Le nouveau mot de passe doit être différent du mot de passe actuel.');
    }
    const passwordHash = await argon2.hash(dto.newPassword, {
      type: argon2.argon2id,
      memoryCost: 19_456,
      timeCost: 2,
      parallelism: 1,
    });
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: { passwordHash, mustChangePassword: false, failedLoginCount: 0, lockedUntil: null },
      }),
      this.prisma.authSession.updateMany({
        where: { userId, id: { not: sessionId }, revokedAt: null },
        data: { revokedAt: new Date() },
      }),
    ]);
    return { success: true };
  }

  private async challengeResponse(
    user: { id: string; email: string; mustChangePassword?: boolean },
    secret: string,
    challengeToken: string,
    setupRequired: boolean,
    mustChangePassword = false,
  ): Promise<unknown> {
    const challenge = await this.prisma.twoFactorChallenge.findUnique({
      where: { tokenHash: hashToken(challengeToken) },
    });
    if (!challenge) {
      await this.prisma.twoFactorChallenge.create({
        data: {
          tokenHash: hashToken(challengeToken),
          userId: user.id,
          purpose: ChallengePurpose.BOOTSTRAP,
          expiresAt: new Date(Date.now() + 10 * 60_000),
        },
      });
    }
    return {
      requiresTwoFactor: true,
      setupRequired,
      mustChangePassword,
      challengeToken,
      ...(setupRequired
        ? { otpAuthUri: authenticator.keyuri(user.email, this.config.getOrThrow('TOTP_ISSUER'), secret) }
        : {}),
    };
  }

  private async recordLoginFailure(userId: string | null, email: string, request: Request): Promise<void> {
    const ipAddress = this.ip(request);
    await this.prisma.$transaction(async (transaction) => {
      await transaction.loginAttempt.create({
        data: { normalizedEmail: email, ipAddress, succeeded: false },
      });
      if (userId) {
        const user = await transaction.user.update({
          where: { id: userId },
          data: { failedLoginCount: { increment: 1 } },
          select: { failedLoginCount: true },
        });
        if (user.failedLoginCount >= 5) {
          await transaction.user.update({
            where: { id: userId },
            data: { lockedUntil: new Date(Date.now() + 15 * 60_000) },
          });
        }
      }
      await transaction.auditLog.create({
        data: {
          actorId: userId,
          action: 'LOGIN_REJECTED',
          entity: 'User',
          entityId: userId,
          ipAddress,
          userAgent: this.userAgent(request),
        },
      });
    });
  }

  private async audit(
    actorId: string | null,
    action: string,
    entity: string,
    entityId: string | null,
    request: Request,
  ): Promise<void> {
    await this.prisma.auditLog.create({
      data: {
        actorId,
        action,
        entity,
        entityId,
        ipAddress: this.ip(request),
        userAgent: this.userAgent(request),
      },
    });
  }

  private ip(request: Request): string {
    return request.ip || 'unknown';
  }

  private userAgent(request: Request): string {
    return request.get('user-agent')?.slice(0, 512) ?? '';
  }
}
