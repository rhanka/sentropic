<script lang="ts">
  import { ChatPermissionRequest, ChatQuestion, PERMISSION_LABELS_FR } from '@sentropic/design-system-svelte';
  import type { ChatArgument, ChatText } from '../ds/contract.ts';
  import type { Locale } from '../i18n/text.ts';
  import { guardAnswers } from './gesture.ts';
  import type { Intent } from './scroll.ts';
  import type { RequestBlock } from './thread.ts';
  import { words } from './words.ts';
  import Arguments from './Arguments.svelte';

  let { block, intent, locale }: { block: RequestBlock; intent: Intent; locale: Locale } = $props();
  const labels = $derived(words(locale));
  const offered = $derived(block.choices.length > 0);
  const applied = $derived(block.delivery === 'chat.answer.applied');
  const pending = $derived(block.delivery === 'chat.answer.sent' || block.delivery === 'control.requesting');
  const error = $derived(!applied && !pending ? block.status : undefined);
  const args = $derived(block.args ?? []);
  const question = $derived(block.toolName === 'AskUserQuestion');
  const first = $derived(args[0]);

  function text(value?: ChatText) {
    const literal = (s: string) => s.replaceAll('⟦', '⟦⟦');
    if (!value || typeof value === 'string') return literal(value ?? '');
    return value.map(piece => piece.name ? '⟦' + piece.name + '⟧' : literal(piece.text)).join('');
  }
  function value(arg?: ChatArgument) {
    if (!arg) return '';
    return 'text' in arg ? text(arg.text) : arg.lines.map(line => text(line.text)).join('\n');
  }
  function answer(value?: string) {
    if (!value || block.disabled || !offered || !block.expiresAt || block.expiresAt <= Date.now()) return;
    intent('st-permission-choice', { toolCallId: block.toolCallId, value });
  }
</script>

{#if !block.labels.title}
  <p role="status">{applied ? labels.delivered : block.status}</p>
{:else}
  {#key block.id + ':' + offered}
    <div use:guardAnswers>
      {#if question}
        <ChatQuestion compact {locale} title={block.labels.title} questionId={block.id} offerRevision={block.id}
          unavailableReason={offered ? undefined : labels.unavailable} disabled={block.disabled}
          labels={{ answerOnDevice: labels.workstation }}
          {pending} {error} expiresAt={block.expiresAt}
          fields={offered ? [{ fieldId: 'choice', type: 'single-choice', header: text(first?.name),
            prompt: value(first), required: true, options: block.options?.map(option => ({
              optionId: option.value, label: text(option.label), description: text(option.description),
            })) }] : undefined}
          actions={offered ? [{ actionId: 'submit', kind: 'submit', label: labels.answer, variant: 'primary' },
            { actionId: 'deny', kind: 'decline', label: labels.skip }] : undefined}
          answers={applied && block.chosen ? [block.chosen === 'deny'
            ? { fieldId: 'choice', type: 'text', text: labels.skip }
            : { fieldId: 'choice', type: 'selection', optionIds: [block.chosen] }] : undefined}
          outcome={applied ? 'applied' : undefined}
          onanswer={response => {
            const choice = response.answers?.[0];
            if (response.kind === 'decline') answer('deny');
            else if (choice?.type === 'selection' && choice.optionIds.length === 1) answer(choice.optionIds[0]);
          }}>
          {#if !offered}<p>{block.detail}</p><pre>{block.target}</pre>{/if}
        </ChatQuestion>
      {:else}
        <ChatPermissionRequest compact controlled title={block.labels.title}
          toolName={block.toolName === 'unknown' ? labels.unknown : block.toolName}
          approvalId={block.id} toolCallId={block.toolCallId} offerRevision={block.id}
          labels={{ ...(locale === 'fr' ? PERMISSION_LABELS_FR : {}), fallbackAction: labels.workstation }}
          fallbackReason={offered ? undefined : labels.unavailable}
          detail={offered ? value(first) : block.target}
          reason={offered ? first?.name === 'command' ? undefined : text(first?.name) : block.detail}
          choices={offered ? [
            { choiceId: 'allow-once', effect: 'allow', lifetime: 'once', label: labels.allow, variant: 'primary' },
            { choiceId: 'deny', effect: 'deny', lifetime: 'once', label: labels.deny },
          ] : undefined}
          disabled={block.disabled} {pending} pendingLabel={block.status} {error} expiresAt={block.expiresAt}
          value={applied ? block.chosen : undefined} onchoose={answer}
          outcome={applied ? block.chosen === 'deny' ? 'denied' : 'applied' : undefined}>
          <Arguments args={args.slice(1)}/>
        </ChatPermissionRequest>
      {/if}
    </div>
  {/key}
  {#if block.notice}<p>{block.notice}</p>{/if}
  {#if !applied}
    <button class="elsewhere" type="button" onclick={() => intent('st-permission-fallback', { toolCallId: block.id })}>
      {block.labels.fallbackAction}
    </button>
  {/if}
{/if}

<style>
  p, pre { margin: .25rem 0; font-size: .75rem; white-space: pre-wrap; overflow-wrap: anywhere; }
  div :global(.st-chatQuestion__stack) { white-space: pre-wrap; overflow-wrap: anywhere; }
  .elsewhere {
    color: var(--st-semantic-text-secondary); background: transparent; border: 0;
    text-decoration: underline; font-size: .75rem; padding: .5rem; cursor: pointer;
  }
</style>
