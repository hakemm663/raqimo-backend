import { Global, Module } from '@nestjs/common';
import { EmailService } from './email.service';

/**
 * Global so any module can inject EmailService without re-importing. There is a
 * single transactional-mail path in the app (Mailjet), so a global provider
 * keeps wiring minimal.
 */
@Global()
@Module({
  providers: [EmailService],
  exports: [EmailService],
})
export class EmailModule {}
