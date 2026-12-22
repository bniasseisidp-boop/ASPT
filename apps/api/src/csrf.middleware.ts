import { ForbiddenException, Injectable, type NestMiddleware } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { NextFunction, Request, Response } from 'express';
import { safeEqual } from './security.js';

@Injectable()
export class CsrfMiddleware implements NestMiddleware {
  constructor(private readonly config: ConfigService) {}

  use(request: Request, _response: Response, next: NextFunction): void {
    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return next();

    const expectedOrigin = new URL(this.config.getOrThrow<string>('APP_ORIGIN')).origin;
    const origin = request.get('origin');
    if ((origin && origin !== expectedOrigin) || (!origin && process.env.NODE_ENV === 'production')) {
      throw new ForbiddenException('Origine de requête non autorisée.');
    }

    const csrfCookie = request.cookies?.aspt_csrf;
    const csrfHeader = request.get('x-csrf-token');
    if (!csrfCookie || !csrfHeader || !safeEqual(csrfCookie, csrfHeader)) {
      throw new ForbiddenException('Jeton de sécurité absent ou invalide.');
    }
    next();
  }
}
