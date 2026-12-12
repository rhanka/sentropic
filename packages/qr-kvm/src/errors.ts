/** Stable, machine-readable failure codes for the QR-KVM codec. */
export type QrKvmErrorCode =
  | 'bad-alphabet'
  | 'bad-group'
  | 'truncated'
  | 'bad-psk-length'
  | 'bad-kdf-id'
  | 'bad-secret-length'
  | 'bad-passphrase'
  | 'bad-magic'
  | 'bad-frame-type'
  | 'bad-transfer-id'
  | 'bad-frame-seq'
  | 'bad-manifest'
  | 'bad-manifest-binding'
  | 'bad-droplet'
  | 'bad-padding'
  | 'incomplete'
  | 'integrity'
  | 'nonce-reuse'
  | 'auth-failed';

/** Base class of every codec rejection: a frame is never partially accepted. */
export class QrKvmError extends Error {
  readonly code: QrKvmErrorCode;

  constructor(code: QrKvmErrorCode, message: string) {
    super(message);
    this.name = 'QrKvmError';
    this.code = code;
  }
}

/** A Base45 packet that is not exactly reversible. */
export class Base45Error extends QrKvmError {
  constructor(code: QrKvmErrorCode, message: string) {
    super(code, message);
    this.name = 'Base45Error';
  }
}
