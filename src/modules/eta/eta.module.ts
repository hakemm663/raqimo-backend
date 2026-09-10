import { Module } from '@nestjs/common';
import { EtaService } from './eta.service';
import { UnavailableSigner } from './unavailable.signer';
import { ETA_SIGNER } from './signer.interface';

/**
 * To go live: replace UnavailableSigner with a ProductionSigner that holds the
 * ETA eSeal certificate, and update the ETA_SIGNER provider below.
 */
@Module({
  providers: [
    EtaService,
    { provide: ETA_SIGNER, useClass: UnavailableSigner },
  ],
  exports: [EtaService],
})
export class EtaModule {}
