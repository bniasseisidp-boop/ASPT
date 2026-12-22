import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { PrismaService } from './prisma.service.js';
import { hashToken, safeEqual } from './security.js';

export interface AuthenticatedRequest extends Request {
  auth: {
    userId: string;
    sessionId: string;
    role: string;
  };
}

@Injectable()
export class SessionGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = request.cookies?.aspt_session;
    if (!token) throw new UnauthorizedException('Connexion requise.');

    const session = await this.prisma.authSession.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: { select: { id: true, role: true, active: true } } },
    });
    if (
      !session
      || session.revokedAt
      || session.expiresAt <= new Date()
      || !session.user.active
      || session.userId !== session.user.id
    ) {
      throw new UnauthorizedException('Session expirée. Reconnectez-vous.');
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      const csrfCookie = request.cookies?.aspt_csrf;
      const csrfHeader = request.get('x-csrf-token');
      if (
        !csrfCookie
        || !csrfHeader
        || !safeEqual(csrfCookie, csrfHeader)
        || !safeEqual(hashToken(csrfCookie), session.csrfHash)
      ) {
        throw new UnauthorizedException('Jeton de sécurité absent ou invalide.');
      }
    }

    request.auth = {
      userId: session.userId,
      sessionId: session.id,
      role: session.user.role,
    };
    if (Date.now() - session.lastSeenAt.getTime() > 5 * 60_000) {
      await this.prisma.authSession.update({
        where: { id: session.id },
        data: { lastSeenAt: new Date() },
      });
    }
    return true;
  }
}
