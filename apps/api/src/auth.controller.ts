import { Body, Controller, Get, Post, Req, Res, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AuthService } from './auth.service.js';
import { SessionGuard, type AuthenticatedRequest } from './auth.guard.js';
import {
  BootstrapDto,
  ChangePasswordDto,
  ForgotPasswordDto,
  LoginDto,
  ResetPasswordDto,
  VerifyTwoFactorDto,
} from './auth.dto.js';

@Controller('auth')
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Get('csrf')
  csrf(@Res({ passthrough: true }) response: Response) {
    return this.authService.csrf(response);
  }

  @Get('bootstrap-status')
  bootstrapStatus() {
    return this.authService.bootstrapStatus();
  }

  @Post('bootstrap')
  @Throttle({ default: { limit: 3, ttl: 60_000 } })
  bootstrap(@Body() dto: BootstrapDto, @Req() request: Request) {
    return this.authService.bootstrap(dto, request);
  }

  @Post('login')
  @Throttle({ default: { limit: 8, ttl: 60_000 } })
  login(@Body() dto: LoginDto, @Req() request: Request) {
    return this.authService.login(dto, request);
  }

  @Post('verify-2fa')
  @Throttle({ default: { limit: 8, ttl: 60_000 } })
  verifyTwoFactor(
    @Body() dto: VerifyTwoFactorDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.authService.verifyTwoFactor(dto, request, response);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('forgot-password')
  forgotPassword(@Body() dto: ForgotPasswordDto) {
    return this.authService.forgotPassword(dto.email);
  }

  @Post('reset-password')
  resetPassword(@Body() dto: ResetPasswordDto) {
    return this.authService.resetPassword(dto);
  }

  @UseGuards(SessionGuard)
  @Get('me')
  me(@Req() request: AuthenticatedRequest) {
    return this.authService.currentUser(request.auth.userId);
  }

  @UseGuards(SessionGuard)
  @Post('logout')
  logout(
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.authService.logout(request.auth.sessionId, response);
  }

  @UseGuards(SessionGuard)
  @Post('change-password')
  changePassword(@Body() dto: ChangePasswordDto, @Req() request: AuthenticatedRequest) {
    return this.authService.changePassword(request.auth.userId, request.auth.sessionId, dto);
  }
}
