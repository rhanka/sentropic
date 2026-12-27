// The source form of a tier configuration, for the suites that also run without
// a Kustomize render, and the lookups both forms share.
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';

const overlays = new URL('../../../deploy/k8s/overlays/', import.meta.url);

/** An env file as Kustomize reads it: comments and blank lines skipped. */
export function readEnv(url: URL): Record<string, string> {
  return Object.fromEntries(readFileSync(url, 'utf8').split('\n')
    .filter((line) => line && !line.startsWith('#')).map((line) => line.split(/=(.*)/su, 2)));
}

/** The ConfigMap the overlay generates, before its name receives the content hash. */
export function overlayConfig(tier: string) {
  const directory = new URL(tier + '/', overlays);
  const [{ name, envs, options }] = parse(readFileSync(new URL('kustomization.yaml', directory), 'utf8')).configMapGenerator;
  const data = Object.assign({}, ...envs.map((file: string) => readEnv(new URL(file, directory)))) as Record<string, string>;
  return { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name } as { name: string; namespace?: string }, immutable: options.immutable, data };
}

/** The ConfigMap the application reads: the one its Deployment names. */
export function appConfig(documents: any[]) {
  const pod = documents.find(({ kind, metadata }) => kind === 'Deployment' && metadata.name === 'remote')?.spec.template.spec;
  const name = pod?.containers[0].envFrom[0].configMapRef.name;
  return documents.find(({ kind, metadata }) => kind === 'ConfigMap' && metadata.name === name);
}

/** What the platform receipt adds to a staged overlay before it can start. */
export const issuedExpiry = () => ({ REMOTE_V1_EXPIRES_AT: new Date(Date.now() + 7 * 86_400_000).toISOString() });
