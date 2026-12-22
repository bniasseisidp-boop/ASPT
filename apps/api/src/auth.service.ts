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
import { PrismaService } from './prisma.service.js';
import { createOpaqueToken, decryptSecret, encryptSecret, hashToken, safeEqual } from './security.js';
import type { BootstrapDto, LoginDto, VerifyTwoFactorDto } from './auth.dto.js';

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
    return this.challengeResponse(user, secret, challengeToken, !user.totpEnabled);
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
      throw new UnauthorizedException('Code invalide ou expiré. Recommencez la connexion.');
    }

    const encryptedSecret = challenge.user.totpSecretEncrypted;
    if (!encryptedSecret) throw new UnauthorizedException('Configuration du second facteur requise.');
    const secret = decryptSecret(
      encryptedSecret,
      this.config.getOrThrow<string>('APP_ENCRYPTION_KEY'),
    );
    if (!authenticator.check(dto.code, secret)) {
      await this.prisma.twoFactorChallenge.update({
        where: { id: challenge.id },
        data: { attempts: { increment: 1 } },
      });
      await this.audit(challenge.userId, 'MFA_REJECTED', 'AuthSession', null, request);
      throw new UnauthorizedException('Code de vérification incorrect.');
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

  private async challengeResponse(
    user: { id: string; email: string },
    secret: string,
    challengeToken: string,
    setupRequired: boolean,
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
