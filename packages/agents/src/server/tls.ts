import { X509Certificate } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { dirname } from 'node:path';
import { generate } from 'selfsigned';
import type { ResolvedServerConfig } from './config.js';
import { writePrivateFile } from './config.js';

/**
 * TLS material for the Web gateway. A self-signed certificate is generated on
 * first use when `tls.enabled` is set and the configured files are missing.
 */

export interface TlsMaterial {
    key: Buffer;
    cert: Buffer;
    keyPath: string;
    certPath: string;
    generated: boolean;
    notAfter?: string;
}

export async function ensureTlsCertificate(config: ResolvedServerConfig): Promise<TlsMaterial> {
    const { keyPath, certPath } = config.tls;
    if (existsSync(keyPath) && existsSync(certPath)) {
        return readTlsMaterial(keyPath, certPath, false);
    }

    const commonName = 'arkcode-local';
    const altNames = [
        { type: 2 as const, value: 'localhost' },
        { type: 7 as const, ip: '127.0.0.1' },
        { type: 7 as const, ip: '::1' }
    ];
    const listenHost = config.listen.host;
    if (listenHost && listenHost !== '0.0.0.0' && listenHost !== '::') {
        altNames.push(isIP(listenHost)
            ? { type: 7 as const, ip: listenHost }
            : { type: 2 as const, value: listenHost });
    }

    const pems = await generate(
        [{ name: 'commonName', value: commonName }],
        {
            notAfterDate: new Date(Date.now() + 825 * 24 * 60 * 60 * 1000),
            keySize: 2048,
            algorithm: 'sha256',
            extensions: [
                { name: 'basicConstraints', cA: false },
                { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
                { name: 'extKeyUsage', serverAuth: true },
                { name: 'subjectAltName', altNames }
            ]
        }
    );

    await mkdir(dirname(certPath), { recursive: true, mode: 0o700 });
    await mkdir(dirname(keyPath), { recursive: true, mode: 0o700 });
    await writePrivateFile(keyPath, pems.private, 0o600);
    await writePrivateFile(certPath, pems.cert, 0o600);
    return readTlsMaterial(keyPath, certPath, true);
}

async function readTlsMaterial(keyPath: string, certPath: string, generated: boolean): Promise<TlsMaterial> {
    const [key, cert] = await Promise.all([readFile(keyPath), readFile(certPath)]);
    let notAfter: string | undefined;
    try {
        notAfter = new X509Certificate(cert).validTo;
    } catch {
        notAfter = undefined;
    }
    return { key, cert, keyPath, certPath, generated, notAfter };
}
