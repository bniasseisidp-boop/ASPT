import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { Role } from './generated/prisma/client.js';
import { AppService } from './app.service.js';
import { SessionGuard, type AuthenticatedRequest } from './auth.guard.js';
import { Roles, RolesGuard } from './roles.guard.js';
import { ResetSystemDto } from './auth.dto.js';
import {
  CreateEstablishmentDto,
  CreateItemDto,
  CreateRequestDto,
  CreateSectorDto,
  CreateUserDto,
  CorrectReceiptDto,
  RequestDecisionDto,
  StockAdjustmentDto,
  StockEntryDto,
  UserStatusDto,
  UpdateAlertRecipientsDto,
  UpdateAlertScheduleDto,
  UpdateSmtpSettingsDto,
} from './data.dto.js';

const ADMIN = [Role.SUPER_ADMIN, Role.ADMIN];
const STOCK_MANAGEMENT = [...ADMIN, Role.STOCK_MANAGER];

@Controller()
@UseGuards(SessionGuard, RolesGuard)
export class AppController {
  constructor(private readonly appService: AppService) {}

  @Get('dashboard')
  dashboard(@Req() request: AuthenticatedRequest) {
    return this.appService.dashboard(request);
  }

  @Get('establishments')
  establishments(@Req() request: AuthenticatedRequest) {
    return this.appService.listEstablishments(request);
  }

  @Roles(...ADMIN)
  @Post('establishments')
  createEstablishment(@Body() dto: CreateEstablishmentDto, @Req() request: AuthenticatedRequest) {
    return this.appService.createEstablishment(dto, request);
  }

  @Roles(...ADMIN)
  @Delete('establishments/:id')
  deleteEstablishment(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.appService.deleteEstablishment(id, request);
  }

  @Get('sectors')
  sectors(@Req() request: AuthenticatedRequest) {
    return this.appService.listSectors(request);
  }

  @Roles(...ADMIN)
  @Post('sectors')
  createSector(@Body() dto: CreateSectorDto, @Req() request: AuthenticatedRequest) {
    return this.appService.createSector(dto, request);
  }

  @Roles(...ADMIN)
  @Delete('sectors/:id')
  deleteSector(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.appService.deleteSector(id, request);
  }

  @Roles(...ADMIN)
  @Get('users')
  users(@Req() request: AuthenticatedRequest) {
    return this.appService.listUsers(request);
  }

  @Roles(...ADMIN)
  @Get('alerts/settings')
  alertSettings(@Req() request: AuthenticatedRequest) {
    return this.appService.getAlertSettings(request);
  }

  @Roles(...ADMIN)
  @Patch('alerts/settings')
  updateAlertSchedule(@Body() dto: UpdateAlertScheduleDto, @Req() request: AuthenticatedRequest) {
    return this.appService.setAlertSchedule(dto, request);
  }

  @Roles(...ADMIN)
  @Patch('alerts/sectors/:sectorId/recipients')
  updateAlertRecipients(
    @Param('sectorId', ParseUUIDPipe) sectorId: string,
    @Body() dto: UpdateAlertRecipientsDto,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.appService.setAlertRecipients(sectorId, dto, request);
  }

  @Roles(Role.SUPER_ADMIN)
  @Get('super-admin/smtp-settings')
  smtpSettings(@Req() request: AuthenticatedRequest) {
    return this.appService.getSmtpSettings(request);
  }

  @Roles(Role.SUPER_ADMIN)
  @Patch('super-admin/smtp-settings')
  updateSmtpSettings(@Body() dto: UpdateSmtpSettingsDto, @Req() request: AuthenticatedRequest) {
    return this.appService.setSmtpSettings(dto, request);
  }

  @Roles(Role.SUPER_ADMIN)
  @Post('super-admin/smtp-test')
  testSmtp(@Req() request: AuthenticatedRequest) {
    return this.appService.sendTestEmail(request);
  }

  @Roles(...ADMIN)
  @Post('users')
  createUser(@Body() dto: CreateUserDto, @Req() request: AuthenticatedRequest) {
    return this.appService.createUser(dto, request);
  }

  @Roles(...ADMIN)
  @Patch('users/:id/active')
  setUserActive(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UserStatusDto,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.appService.setUserActive(id, dto.active, request);
  }

  @Roles(...ADMIN)
  @Delete('users/:id')
  deleteUser(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.appService.deleteUser(id, request);
  }

  @Get('items')
  items(@Req() request: AuthenticatedRequest) {
    return this.appService.listItems(request);
  }

  @Roles(...ADMIN)
  @Post('items')
  createItem(@Body() dto: CreateItemDto, @Req() request: AuthenticatedRequest) {
    return this.appService.createItem(dto, request);
  }

  @Roles(...ADMIN)
  @Delete('items/:id')
  deleteItem(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.appService.deleteItem(id, request);
  }

  @Get('stock')
  stock(@Req() request: AuthenticatedRequest) {
    return this.appService.listStock(request);
  }

  @Roles(...STOCK_MANAGEMENT)
  @Post('stock/entries')
  createStockEntry(@Body() dto: StockEntryDto, @Req() request: AuthenticatedRequest) {
    return this.appService.createStockEntry(dto, request);
  }

  @Roles(...STOCK_MANAGEMENT)
  @Post('stock/adjustments')
  adjustStock(@Body() dto: StockAdjustmentDto, @Req() request: AuthenticatedRequest) {
    return this.appService.adjustStock(dto, request);
  }

  @Roles(...STOCK_MANAGEMENT)
  @Delete('stock/:id')
  deleteStockLevel(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.appService.deleteStockLevel(id, request);
  }

  @Get('requests')
  requests(@Req() request: AuthenticatedRequest) {
    return this.appService.listRequests(request);
  }

  @Post('requests')
  createRequest(@Body() dto: CreateRequestDto, @Req() request: AuthenticatedRequest) {
    return this.appService.createRequest(dto, request);
  }

  @Roles(...STOCK_MANAGEMENT)
  @Patch('requests/:id/approve')
  approveRequest(@Param('id', ParseUUIDPipe) id: string, @Req() request: AuthenticatedRequest) {
    return this.appService.approveRequest(id, request);
  }

  @Roles(...STOCK_MANAGEMENT)
  @Patch('requests/:id/reject')
  rejectRequest(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RequestDecisionDto,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.appService.rejectRequest(id, dto, request);
  }

  @Roles(...STOCK_MANAGEMENT)
  @Patch('requests/:id/issue')
  issueRequest(@Param('id', ParseUUIDPipe) id: string, @Req() request: AuthenticatedRequest) {
    return this.appService.issueRequest(id, request);
  }

  @Roles(...STOCK_MANAGEMENT)
  @Delete('requests/:id')
  deleteRequest(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.appService.deleteRequest(id, request);
  }

  @Patch('requests/:id/confirm')
  confirmRequest(@Param('id', ParseUUIDPipe) id: string, @Req() request: AuthenticatedRequest) {
    return this.appService.confirmRequest(id, request);
  }

  @Patch('requests/:id/contest')
  contestRequest(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RequestDecisionDto,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.appService.contestRequest(id, dto, request);
  }

  @Get('movements')
  movements(@Req() request: AuthenticatedRequest) {
    return this.appService.listMovements(request);
  }

  @Roles(...STOCK_MANAGEMENT)
  @Patch('movements/:id/correction')
  correctReceipt(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CorrectReceiptDto,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.appService.correctStockEntry(id, dto, request);
  }

  @Roles(...STOCK_MANAGEMENT)
  @Delete('movements/:id')
  deleteMovement(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.appService.deleteMovement(id, request);
  }

  @Get('documents')
  documents(@Req() request: AuthenticatedRequest) {
    return this.appService.listDocuments(request);
  }

  @Roles(...STOCK_MANAGEMENT)
  @Delete('documents/:id')
  deleteDocument(
    @Param('id', ParseUUIDPipe) id: string,
    @Req() request: AuthenticatedRequest,
  ) {
    return this.appService.deleteDocument(id, request);
  }

  @Get('reports')
  reports(@Query('month') month: string, @Req() request: AuthenticatedRequest) {
    return this.appService.report(month, request);
  }

  @Get('reports/export.xls')
  async exportReportExcel(
    @Query('month') month: string,
    @Req() request: AuthenticatedRequest,
    @Res() response: Response,
  ) {
    const buffer = await this.appService.exportReportExcel(month, request);
    response.setHeader('Content-Type', 'application/vnd.ms-excel');
    response.setHeader('Content-Disposition', `attachment; filename="rapport-ASPT-${month}.xls"`);
    response.send(buffer);
  }

  @Get('reports/export.pdf')
  async exportReportPdf(
    @Query('month') month: string,
    @Req() request: AuthenticatedRequest,
    @Res() response: Response,
  ) {
    const buffer = await this.appService.exportReportPdf(month, request);
    response.setHeader('Content-Type', 'application/pdf');
    response.setHeader('Content-Disposition', `attachment; filename="rapport-ASPT-${month}.pdf"`);
    response.send(buffer);
  }

  @Roles(...ADMIN)
  @Get('audit')
  audit(@Req() request: AuthenticatedRequest) {
    return this.appService.listAudit(request);
  }

  @Roles(Role.SUPER_ADMIN)
  @Post('system/reset')
  resetSystem(@Body() dto: ResetSystemDto, @Req() request: AuthenticatedRequest) {
    return this.appService.resetSystem(dto, request);
  }
}
