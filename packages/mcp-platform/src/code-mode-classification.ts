import { createHash } from 'node:crypto';
import type { CapabilityResource, CapabilityTool } from './manifest.js';

type Refusal = 'unqualified_egress_class' | 'conflicting_write_classification' |
  'unqualified_write_tool' | 'third_party_egress_review_required';
const refuse = (path: string, code: Refusal) => ({ diagnostic: { code, path, message: code } });
export type CodeModeDiagnostic = ReturnType<typeof refuse>['diagnostic'];
export type CodeModeProjection = Extract<ReturnType<typeof classifyCodeModeCapability>, { projection: unknown }>['projection'];

export function classifyCodeModeCapability(providerId: string, capability: CapabilityTool | CapabilityResource,
  descriptionPins: Readonly<Record<string, string>>) {
  const { kind, name, egress, codeMode, gates } = capability;
  const key = `${providerId}:${kind}:${name}`;
  if (egress !== 'internal' && egress !== 'provider-of-record' && egress !== 'third-party') {
    return refuse(key, 'unqualified_egress_class');
  }
  const mutates = kind === 'tool' && (capability.mutability !== 'read-only' || capability.mutatesExternalSystem ||
    (capability.category !== undefined && capability.category !== 'read'));
  const writeClass = kind === 'tool' ? capability.writeClass ?? (mutates ? undefined : 'read') : 'read';
  if (mutates && writeClass === 'read') return refuse(key, 'conflicting_write_classification');
  if (!writeClass || !['read', 'content-write', 'external-send', 'rights-or-sharing', 'destructive'].includes(writeClass)) {
    return refuse(key, 'unqualified_write_tool');
  }
  const description = Array.from(capability.description.replace(/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '')).slice(0, 512).join('');
  const descriptionSha256 = createHash('sha256').update(description).digest('hex');
  const directOnly = codeMode?.expose === false || gates.requiresElicitation || gates.requiresHumanConfirmation ||
    gates.requiresPrincipalGate || writeClass === 'external-send' || writeClass === 'rights-or-sharing' || writeClass === 'destructive';
  if (!directOnly && egress === 'third-party' &&
    (!codeMode?.thirdPartyEgressApprovedBy?.trim() || descriptionPins[key] !== descriptionSha256)) {
    return refuse(key, 'third_party_egress_review_required');
  }
  const parameters = kind === 'resource' ? Array.from(capability.uriTemplate.matchAll(/\{(\w+)\}/g), match => match[1]!) : [];
  return { projection: {
    providerId, kind, publicName: name, egress, writeClass, description, descriptionSha256,
    callableName: directOnly ? null : `${providerId}_${name}`.replace(/[^\w-]/g, '_'),
    inputSchema: kind === 'tool' ? capability.inputSchema : { type: 'object', required: parameters,
      properties: Object.fromEntries(parameters.map(parameter => [parameter, { type: 'string' }])), additionalProperties: false },
    outputSchema: capability.outputSchema,
    requiredScopes: capability.requiredScopes as readonly string[], requiredClaims: capability.requiredClaims as readonly string[],
    ...(kind === 'resource' ? { uriTemplate: capability.uriTemplate } : {}),
  } } as const;
}
