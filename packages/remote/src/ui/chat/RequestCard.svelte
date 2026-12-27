<script lang="ts">
  import { ChatPermissionRequest, ChatQuestion, PERMISSION_LABELS_FR } from '@sentropic/design-system-svelte';
  import type { ChatArgument } from '../ds/contract.ts';
  import type { Locale } from '../i18n/text.ts';
  import { guardAnswers } from './gesture.ts';
  import { readable as text, questionFields, selections } from './questions.ts';
  import type { Intent } from './scroll.ts';
  import type { RequestBlock } from './thread.ts';
  import { words } from './words.ts';
  import Arguments from './Arguments.svelte';

  let { block, intent, locale }: { block: RequestBlock; intent: Intent; locale: Locale } = $props();
  const labels = $derived(words(locale));
  const offered = $derived(block.choices.length > 0);
  const applied = $derived(block.delivery === 'chat.answer.applied');
  const pending = $derived(block.delivery === 'chat.answer.sent' || block.delivery === 'control.requesting');
  const status = $derived(block.delivery === 'chat.answer.uncertain' ? labels.uncertain :
    block.delivery === 'chat.answer.refused' ? labels.refused : applied ? labels.delivered : block.status);
  const error = $derived(!applied && !pending ? status : undefined);
  const args = $derived(block.args ?? []);
  const question = $derived(block.toolName === 'AskUserQuestion');
  const first = $derived(args[0]);

  // Only the qualified single-choice form can be sent through the current session.
  const limits = { selections: 1, characters: 0 };
  const groups = $derived(block.options && first ? [{
    header: first.name ?? '', question: 'text' in first ? first.text : value(first),
    options: block.options, multiSelect: false, freeText: false,
  }] : []);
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
  <p role="status">{status}</p>
{:else}
  {#key block.id + ':' + offered}
    <div use:guardAnswers={block.disabled}>
      {#if question}
        <ChatQuestion compact {locale} title={block.labels.title} questionId={block.id} offerRevision={block.id}
          unavailableReason={offered ? undefined : labels.unavailable} disabled={block.disabled}
          labels={{ answerOnDevice: labels.workstation, ...(pending ? { pending: block.status } : {}) }}
          {pending} {error} expiresAt={block.expiresAt}
          fields={offered ? questionFields(groups, limits, labels.alternative) : undefined}
          actions={offered ? [{ actionId: 'submit', kind: 'submit', label: labels.answer, variant: 'primary' },
            { actionId: 'deny', kind: 'decline', label: labels.skip }] : undefined}
          answers={applied && block.chosen ? [block.chosen === 'deny'
            ? { fieldId: 'choice-0', type: 'text', text: labels.skip }
            : { fieldId: 'choice-0', type: 'selection', optionIds: [block.chosen] }] : undefined}
          outcome={applied ? 'applied' : undefined}
          onanswer={response => {
            const chosen = selections(groups, response.answers ?? [], limits);
            if (response.kind === 'decline') answer('deny');
            else if (chosen?.length === 1 && chosen[0].options.length === 1) answer(String(chosen[0].options[0]));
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
  {#if applied}
    <p role="status">{status}</p>
  {:else}
    <button class="elsewhere" type="button" onclick={() => intent('st-permission-fallback', { toolCallId: block.id })}>
      {offered && (!block.disabled || pending) ? block.labels.fallbackAction : labels.open}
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
