import { ConflictException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import nodemailer, { type Transporter } from 'nodemailer';
import type { UpdateSmtpSettingsDto } from './data.dto.js';
import { PrismaService } from './prisma.service.js';

type SmtpConfiguration = {
  host: string;
  port: number;
  secure: boolean;
  fromAddress: string;
  username?: string;
  password?: string;
};

export type PublicSmtpSettings = {
  configured: boolean;
  host: string;
  port: number;
  secure: boolean;
  fromAddress: string;
};

@Injectable()
export class MailService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  async publicSettings(): Promise<PublicSmtpSettings> {
    const stored = await this.prisma.alertSettings.findUnique({
      where: { id: 1 },
      select: { smtpConfigEncrypted: true },
    });
    let configuration: SmtpConfiguration | undefined;
    if (stored?.smtpConfigEncrypted) {
      try {
        configuration = this.decrypt(stored.smtpConfigEncrypted);
      } catch {
        configuration = undefined;
      }
    }
    return {
      configured: Boolean(configuration),
      host: configuration?.host ?? '',
      port: configuration?.port ?? 587,
      secure: configuration?.secure ?? false,
      fromAddress: configuration?.fromAddress ?? '',
    };
  }

  async updateSettings(dto: UpdateSmtpSettingsDto): Promise<PublicSmtpSettings> {
    const row = await this.prisma.alertSettings.upsert({
      where: { id: 1 },
      create: { id: 1 },
      update: {},
      select: { smtpConfigEncrypted: true },
    });
    const previous = row.smtpConfigEncrypted ? this.decrypt(row.smtpConfigEncrypted) : undefined;
    const username = dto.clearCredentials
      ? undefined
      : dto.username?.trim() || previous?.username;
    const password = dto.clearCredentials
      ? undefined
      : dto.password || previous?.password;
    if (Boolean(username) !== Boolean(password)) {
      throw new ConflictException('Le nom d’utilisateur et le mot de passe SMTP doivent être fournis ensemble.');
    }

    const configuration: SmtpConfiguration = {
      host: dto.host.trim(),
      port: dto.port,
      secure: dto.secure,
      fromAddress: dto.fromAddress.trim().toLowerCase(),
      ...(username && password ? { username, password } : {}),
    };
    await this.prisma.alertSettings.update({
      where: { id: 1 },
      data: { smtpConfigEncrypted: this.encrypt(configuration) },
    });
    return this.publicSettings();
  }

  async send(to: string[], subject: string, text: string): Promise<void> {
    const stored = await this.prisma.alertSettings.findUnique({
      where: { id: 1 },
      select: { smtpConfigEncrypted: true },
    });
    if (!stored?.smtpConfigEncrypted) {
      throw new ConflictException('Le serveur email n’est pas encore configuré par le super administrateur.');
    }
    const configuration = this.decrypt(stored.smtpConfigEncrypted);
    const transporter = this.createTransporter(configuration);
    try {
      await transporter.sendMail({
        from: configuration.fromAddress,
        to,
        subject,
        text,
      });
    } finally {
      transporter.close();
    }
  }

  async sendHtml(to: string[], subject: string, html: string): Promise<void> {
    const stored = await this.prisma.alertSettings.findUnique({
      where: { id: 1 },
      select: { smtpConfigEncrypted: true },
    });
    if (!stored?.smtpConfigEncrypted) {
      throw new ConflictException('Le serveur email n’est pas encore configuré par le super administrateur.');
    }
    const configuration = this.decrypt(stored.smtpConfigEncrypted);
    const transporter = this.createTransporter(configuration);
    try {
      await transporter.sendMail({
        from: configuration.fromAddress,
        to,
        subject,
        html,
      });
    } finally {
      transporter.close();
    }
  }

  private createTransporter(configuration: SmtpConfiguration): Transporter {
    return nodemailer.createTransport({
      host: configuration.host,
      port: configuration.port,
      secure: configuration.secure,
      ...(configuration.username && configuration.password
        ? { auth: { user: configuration.username, pass: configuration.password } }
        : {}),
    });
  }

  private encrypt(configuration: SmtpConfiguration): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey(), iv);
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(configuration), 'utf8'),
      cipher.final(),
    ]);
    return [
      iv.toString('base64'),
      cipher.getAuthTag().toString('base64'),
      ciphertext.toString('base64'),
    ].join('.');
  }

  private decrypt(encrypted: string): SmtpConfiguration {
    const [encodedIv, encodedTag, encodedCiphertext] = encrypted.split('.');
    if (!encodedIv || !encodedTag || !encodedCiphertext) {
      throw new Error('Le réglage SMTP chiffré est invalide.');
    }
    const decipher = createDecipheriv(
      'aes-256-gcm',
      this.encryptionKey(),
      Buffer.from(encodedIv, 'base64'),
    );
    decipher.setAuthTag(Buffer.from(encodedTag, 'base64'));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(encodedCiphertext, 'base64')),
      decipher.final(),
    ]).toString('utf8');
    const value: unknown = JSON.parse(plaintext);
    if (!this.isSmtpConfiguration(value)) {
      throw new Error('Le réglage SMTP enregistré est incomplet.');
    }
    return value;
  }

  private encryptionKey(): Buffer {
    const key = Buffer.from(this.config.getOrThrow<string>('APP_ENCRYPTION_KEY'), 'hex');
    if (key.length !== 32) throw new Error('APP_ENCRYPTION_KEY doit contenir 32 octets.');
    return key;
  }

  private isSmtpConfiguration(value: unknown): value is SmtpConfiguration {
    if (typeof value !== 'object' || value === null) return false;
    if (
      !('host' in value) || typeof value.host !== 'string'
      || !('port' in value) || typeof value.port !== 'number'
      || !('secure' in value) || typeof value.secure !== 'boolean'
      || !('fromAddress' in value) || typeof value.fromAddress !== 'string'
    ) return false;
    return (
      (!('username' in value) || typeof value.username === 'string')
      && (!('password' in value) || typeof value.password === 'string')
    );
  }
}
