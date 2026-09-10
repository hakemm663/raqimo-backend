import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { loadEnv } from '../../config/env';
import type { EtaSignerStrategy } from './signer.interface';

/**
 * Default ETA signer.
 *
 * Used when ETA_ENABLED is false or when the ETA certificate has not been
 * installed. Any code path that calls sign() gets a clear error rather than a
 * silent no-op or a document submitted without a signature.
 *
 * To go live:
 *   1. Obtain the eSeal certificate from the ETA onboarding portal.
 *   2. Install it in the deployment secrets (never in source control).
 *   3. Implement ProductionSigner using the @trust/node-webpki or
 *      equivalent SDK supplied by ITIDA, injecting ETA_SIGNER in EtaModule.
 */
@Injectable()
export class UnavailableSigner implements EtaSignerStrategy {
  private readonly env = loadEnv();

  async sign(_documentJson: Record<string, unknown>): Promise<Record<string, unknown>> {
    const reason = this.env.ETA_ENABLED
      ? 'ETA is enabled but no signing certificate is installed. ' +
        'Follow the onboarding guide and set ETA_CLIENT_ID / ETA_CLIENT_SECRET.'
      : 'ETA e-invoicing is not enabled on this environment. ' +
        'Set ETA_ENABLED=true and provide your ETA certificate to go live.';

    throw new ServiceUnavailableException(reason);
  }
}
