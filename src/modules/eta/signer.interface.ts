/**
 * ETA e-invoicing: signing strategy.
 *
 * The Egyptian Tax Authority requires signed XML invoices (ITIDA format).
 * The certificate and private key are issued per merchant by the ETA and
 * stored as protected secrets — they never touch source control.
 *
 * This interface lets the rest of the codebase build, validate, and test
 * e-invoice documents independently of whether a real certificate is
 * configured. In production, swap in ProductionSigner; in test environments
 * and while waiting for ETA certificate approval, UnavailableSigner is the
 * default and prevents silent no-ops.
 */
export interface EtaSignerStrategy {
  /**
   * Signs an ETA invoice document.
   *
   * @param documentJson The ETA-format document object
   * @returns The document with a signature block appended, ready to submit
   * @throws ServiceUnavailableException when the signer is not configured
   */
  sign(documentJson: Record<string, unknown>): Promise<Record<string, unknown>>;
}

export const ETA_SIGNER = Symbol('ETA_SIGNER');
