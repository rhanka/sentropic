import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { db } from '../../../src/db/client';
import { chatSessions } from '../../../src/db/schema';
import { setCmMembershipState } from '../../../src/services/identity/cm-tenancy';
import { PLATFORM_TENANT_ID } from '../../../src/services/workspace-service';
import { cmDeleteTenantMembershipsForUser } from '../../utils/cm-identity-test-store';
import { createAdmittedChatMessage } from '../../utils/cm-chat-fixture';
import { cleanupAuthData, createAuthenticatedUser, type TestUser } from '../../utils/auth-helper';

vi.mock('../../../src/services/llm-runtime', () => ({ callLLMStream: vi.fn() }));
import { callLLMStream } from '../../../src/services/llm-runtime';
import { productArtifactTransport } from '../../../src/services/artifacts/instance';
import { chatService } from '../../../src/services/chat-service';
import { CHAT_COMMON_PROMPTS } from '../../../src/config/default-chat-system';

describe('compiled host registry in real chat model discovery', () => {
  let user: TestUser;
  let evaluationTemplate: string;
  beforeEach(async () => {
    evaluationTemplate = CHAT_COMMON_PROMPTS.reasoning_effort_eval;
    CHAT_COMMON_PROMPTS.reasoning_effort_eval = '';
    vi.stubEnv('APP_ARTIFACT_HOST_ENABLED', '1');
    user = await createAuthenticatedUser('editor');
    await setCmMembershipState(user.id, PLATFORM_TENANT_ID, { status: 'approved', role: 'member', decidedBy: 'test' });
  });
  afterEach(async () => {
    CHAT_COMMON_PROMPTS.reasoning_effort_eval = evaluationTemplate;
    vi.unstubAllEnvs();
    vi.mocked(callLLMStream).mockReset();
    await cleanupAuthData();
  });

  it('should offer exact permitted compiled tools to real generation and omit them after revocation', async () => {
    const { tools: compiled } = await productArtifactTransport.ready;
    const names = [...compiled].filter(([, tool]) => tool.providerId === 'sentropic.artifacts').map(([name]) => name);
    const other = await createAuthenticatedUser('guest');
    await setCmMembershipState(other.id, PLATFORM_TENANT_ID, { status: 'approved', role: 'member', decidedBy: 'test' });
    const seen = new Map<string, string[]>();
    vi.mocked(callLLMStream).mockImplementation(async function* (options) {
      seen.set(options.userId!, (options.tools ?? []).flatMap(tool => tool.type === 'function' ? [tool.function.name] : []));
      yield { type: 'content_delta', data: { delta: 'Catalog-qualified reply.' } };
      yield { type: 'done', data: {} };
    });
    // Same creation/admission split as chat-turn: the post-revocation run
    // creates without admission so generation (not creation) fail-closes.
    const run = async (actor: TestUser, admitted = true) => {
      const input = { userId: actor.id,
        workspaceId: actor.workspaceId!, content: 'Show artifact tools', model: 'gpt-4.1-nano' };
      const turn = admitted
        ? await createAdmittedChatMessage(input)
        : await chatService.createUserMessageWithAssistantPlaceholder(input);
      await db.update(chatSessions).set({ title: 'Host catalog test' }).where(eq(chatSessions.id, turn.sessionId));
      await chatService.runAssistantGeneration({ userId: actor.id, ...turn });
    };
    await Promise.all([run(user), run(other)]);
    const offered = (actor: TestUser) => seen.get(actor.id)?.filter(name => compiled.has(name));
    expect(offered(user)?.sort()).toEqual(names.sort());
    expect(offered(other)).toEqual(['artifacts_get', 'artifacts_list']);
    await cmDeleteTenantMembershipsForUser(other.id);
    await run(other, false);
    expect(seen.get(other.id)).toEqual([]);
    vi.stubEnv('APP_ARTIFACT_HOST_ENABLED', '0');
    await run(user);
    expect(offered(user)).toEqual([]);
  });
});
