import { Role } from './generated/prisma/client.js';
import {
  ArrayUnique,
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Matches,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export class CreateEstablishmentDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;
}

export class CreateSectorDto {
  @IsUUID()
  establishmentId!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;
}

export class MembershipDto {
  @IsUUID()
  establishmentId!: string;

  @IsOptional()
  @IsUUID()
  sectorId?: string;
}

export class CreateUserDto {
  @IsString()
  @MinLength(2)
  @MaxLength(120)
  name!: string;

  @IsEmail()
  @MaxLength(254)
  email!: string;

  @IsString()
  @MinLength(14)
  @MaxLength(128)
  password!: string;

  @IsEnum(Role)
  role!: Role;

  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => MembershipDto)
  memberships!: MembershipDto[];
}

export class CreateItemDto {
  @IsString()
  @MinLength(2)
  @MaxLength(160)
  name!: string;

  @IsString()
  @MinLength(2)
  @MaxLength(100)
  category!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(32)
  unit!: string;

  @IsInt()
  @Min(0)
  @Max(1_000_000)
  threshold!: number;
}

export class StockEntryDto {
  @IsUUID()
  itemId!: string;

  @IsUUID()
  sectorId!: string;

  @IsInt()
  @Min(1)
  @Max(1_000_000)
  quantity!: number;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class StockAdjustmentDto {
  @IsUUID()
  itemId!: string;

  @IsUUID()
  sectorId!: string;

  @IsInt()
  @Min(0)
  @Max(1_000_000)
  countedQuantity!: number;

  @IsString()
  @MinLength(3)
  @MaxLength(1000)
  reason!: string;
}

export class CorrectReceiptDto {
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  quantity!: number;
}

export class CreateRequestDto {
  @IsUUID()
  itemId!: string;

  @IsUUID()
  sectorId!: string;

  @IsInt()
  @Min(1)
  @Max(1_000_000)
  quantity!: number;

  @IsOptional()
  @IsUUID()
  requesterId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  note?: string;
}

export class RequestDecisionDto {
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  reason?: string;
}

export class UserStatusDto {
  @IsBoolean()
  active!: boolean;
}

export class UpdateAlertRecipientsDto {
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsUUID('4', { each: true })
  userIds!: string[];
}

export class UpdateAlertScheduleDto {
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/)
  dailyReminderTime!: string;
}

export class UpdateSmtpSettingsDto {
  @IsString()
  @MinLength(2)
  @MaxLength(253)
  host!: string;

  @IsInt()
  @Min(1)
  @Max(65535)
  port!: number;

  @IsBoolean()
  secure!: boolean;

  @IsEmail()
  @MaxLength(254)
  fromAddress!: string;

  @IsOptional()
  @IsString()
  @MaxLength(254)
  username?: string;

  @IsOptional()
  @IsString()
  @MaxLength(512)
  password?: string;

  @IsOptional()
  @IsBoolean()
  clearCredentials?: boolean;
}
