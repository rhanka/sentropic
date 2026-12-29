import { connect } from 'node:tls';

const TIMEOUT_MS = 10_000;

export interface CertificateEntryPoint {
  /** Address of the entry point, not the domain: the DNS is not asked. */
  readonly host: string;
  readonly port: number;
  /** Extra authority to trust instead of the public ones. */
  readonly ca?: string;
}

/**
 * Opens https on the entry point for a domain and gives the end of its certificate, as UTC ISO 8601 text.
 * `null`: no certificate that a browser accepts for this domain. An entry point that does not answer is an error.
 */
export function readCertificateEnd(domain: string, { host, port, ca }: CertificateEntryPoint): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port, servername: domain, ...(ca ? { ca } : {}) });
    const timer = setTimeout(() => socket.destroy(new Error('timeout')), TIMEOUT_MS);
    socket.once('secureConnect', () => {
      // An error thrown here would stop the process: Node can give an empty certificate.
      const end = Date.parse(socket.getPeerCertificate()?.valid_to);
      resolve(Number.isNaN(end) ? null : new Date(end).toISOString());
      socket.destroy();
    });
    socket.once('error', () => {
      // Node sets authorizationError only when it refused the certificate itself.
      if (socket.authorizationError) resolve(null);
      else reject(new Error('domain certificate: the entry point is not available'));
    });
    socket.once('close', () => {
      clearTimeout(timer);
      reject(new Error('domain certificate: the entry point is not available'));
    });
  });
}
