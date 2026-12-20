import type {
  DossierReturnAuthContext,
  DossierReturnCloseResult,
  DossierReturnRegisterResult,
} from './contracts.js';
import type { DossierReturnRegistrationStore } from './store.js';

export const DOSSIER_RETURN_REGISTER_TOOL_NAME = 'artifacts_dossier_return_register' as const;
export const DOSSIER_RETURN_CLOSE_TOOL_NAME = 'artifacts_dossier_return_close' as const;

export interface DossierReturnToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema: Record<string, unknown>;
  readonly mutability: 'state-transition';
  readonly idempotency: { readonly required: boolean; readonly scope: 'principal' };
  readonly gates: {
    readonly requiresElicitation: false;
    readonly requiresHumanConfirmation: false;
    readonly requiresPrincipalGate: false;
  };
}

const str = { type: 'string', minLength: 1 } as const;

/** Byte-stable tool definition for server-side dossier-return registration (lot S6). */
export const DOSSIER_RETURN_REGISTER_TOOL: DossierReturnToolDefinition = Object.freeze({
  name: DOSSIER_RETURN_REGISTER_TOOL_NAME,
  description:
    'Register a published decision-dossier artifact for the return flow. The server derives the owner principal from authentication, mints an opaque mailbox bound to (owner, relay), and forces proof to native-required.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: [
      'artifactId', 'federation', 'workspaceId', 'relay',
      'releaseId', 'documentDigest', 'publishedAt', 'requester', 'questions',
    ],
    properties: {
      artifactId: str,
      federation: str,
      workspaceId: str,
      relay: str,
      releaseId: str,
      documentDigest: str,
      publishedAt: str,
      requester: {
        type: 'object',
        additionalProperties: false,
        required: ['instance', 'h2aSessionId'],
        properties: { instance: str, h2aSessionId: str },
      },
      questions: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['code', 'questionId', 'trackDecisionId', 'proof', 'options'],
          properties: {
            code: { type: 'string', pattern: '^D[1-9][0-9]*$' },
            questionId: str,
            trackDecisionId: { type: ['string', 'null'] },
            proof: { const: 'native-required' },
            options: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['code', 'optionId'],
                properties: { code: { type: 'string', pattern: '^[A-Z]+$' }, optionId: str },
              },
            },
          },
        },
      },
    },
  },
  outputSchema: { type: 'object', additionalProperties: true },
  mutability: 'state-transition',
  idempotency: { required: false, scope: 'principal' as const },
  gates: { requiresElicitation: false, requiresHumanConfirmation: false, requiresPrincipalGate: false } as const,
});

/** Byte-stable tool definition for closing a dossier-return registration with purge (lot S6 / F8.4). */
export const DOSSIER_RETURN_CLOSE_TOOL: DossierReturnToolDefinition = Object.freeze({
  name: DOSSIER_RETURN_CLOSE_TOOL_NAME,
  description:
    'Close a dossier-return registration owned by the caller and purge all messages and deliveries (including leased deliveries) belonging to it.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['registrationId'],
    properties: { registrationId: str },
  },
  outputSchema: { type: 'object', additionalProperties: true },
  mutability: 'state-transition',
  idempotency: { required: false, scope: 'principal' as const },
  gates: { requiresElicitation: false, requiresHumanConfirmation: false, requiresPrincipalGate: false } as const,
});

export const createDossierReturnTools = (deps: {
  readonly store: DossierReturnRegistrationStore;
}) => Object.freeze({
  definitions: Object.freeze([DOSSIER_RETURN_REGISTER_TOOL, DOSSIER_RETURN_CLOSE_TOOL]),
  register: (
    args: unknown,
    context: DossierReturnAuthContext,
  ): Promise<DossierReturnRegisterResult> => deps.store.register({ context, input: args }),
  close: (
    args: unknown,
    context: DossierReturnAuthContext,
  ): Promise<DossierReturnCloseResult> => {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) {
      return Promise.resolve({ ok: false, reason: 'invalid_input' });
    }
    const keys = Object.keys(args as Record<string, unknown>);
    if (keys.length !== 1 || keys[0] !== 'registrationId') {
      return Promise.resolve({ ok: false, reason: 'invalid_input' });
    }
    return deps.store.closeRegistration({
      context,
      registrationId: String((args as Record<string, unknown>)['registrationId'] ?? ''),
    });
  },
});
