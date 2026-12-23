import { IsEmail, IsString, Matches, MaxLength, MinLength } from 'class-validator';

export class BootstrapDto {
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

  @IsString()
  @MinLength(32)
  @MaxLength(128)
  bootstrapToken!: string;
}

export class LoginDto {
  @IsEmail()
  @MaxLength(254)
  email!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(128)
  password!: string;
}

export class VerifyTwoFactorDto {
  @IsString()
  @MinLength(32)
  @MaxLength(128)
  challengeToken!: string;

  @Matches(/^\d{6}$/)
  code!: string;
}

export class ForgotPasswordDto {
  @IsEmail()
  @MaxLength(254)
  email!: string;
}

export class ResetPasswordDto {
  @IsString()
  @MinLength(32)
  @MaxLength(128)
  token!: string;

  @Matches(/^\d{6}$/)
  code!: string;

  @IsString()
  @MinLength(14)
  @MaxLength(128)
  password!: string;
}

export class ChangePasswordDto {
  @IsString()
  @MinLength(14)
  @MaxLength(128)
  currentPassword!: string;

  @IsString()
  @MinLength(14)
  @MaxLength(128)
  newPassword!: string;
}

export class ResetSystemDto {
  @IsString()
  @MinLength(14)
  @MaxLength(128)
  password!: string;
}
