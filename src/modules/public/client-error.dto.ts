import { IsIn, IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';

/** A crash report from the web app (raqimo-web: src/lib/errorReporting.ts). */
export class ClientErrorDto {
  @IsString()
  @Length(1, 300)
  message!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  stack?: string;

  @IsString()
  @MaxLength(200)
  @Matches(/^\/[^?#]*$/, { message: 'path must not carry a query string.' })
  path!: string;

  @IsIn(['render', 'window', 'promise'])
  source!: 'render' | 'window' | 'promise';

  @IsString()
  @MaxLength(12)
  release!: string;
}
