<script lang="ts">
  import { untrack } from 'svelte';
  import { ChatPermissionRequest, ChatQuestion, PERMISSION_LABELS_FR } from '@sentropic/design-system-svelte';
  import type { ChatArgument } from '../ds/contract.ts';
  import { messages } from '../i18n/messages.ts';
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
  const status = $derived(block.status);
  const error = $derived(!applied && !pending ? status : undefined);
  const args = $derived(block.args ?? []);
  const question = $derived(block.toolName === 'AskUserQuestion');
  const first = $derived(args[0]);
  const detail = $derived(first ? value(first) : block.target);
  let overflows = $state(false);
  let more = $state(false);

  // The design system requires a plain detail for permission checks. Decorate only
  // the exact pieces the reader identified, never lookalike text in the command.
  function inspect(root: HTMLElement) {
    $effect(() => {
      // An unrelated catalogue update can give the same text a new argument object.
      if (!detail || question) return;
      const arg = untrack(() => first);
      const frame = root.querySelector<HTMLElement>('.st-chatPermission__desc pre');
      const code = frame?.querySelector('code');
      if (!frame || !code || !arg) return;
      const original = [...code.childNodes];
      const lines = 'text' in arg ? [arg.text] : arg.lines.map(line => line.text);
      if (lines.some(line => typeof line !== 'string')) {
        const pieces = lines.flatMap((line, i) => [
          ...(i ? [{ text: '\n' }] : []), ...(typeof line === 'string' ? [{ text: line }] : line),
        ]);
        code.replaceChildren(...pieces.map(piece => {
          if (!piece.name) return text(piece.text);
          const mark = root.ownerDocument.createElement('span');
          mark.className = 'st-chatSign';
          mark.setAttribute('role', 'img');
          mark.setAttribute('aria-label', piece.name);
          mark.textContent = text([piece]);
          return mark;
        }));
      }
      const check = () => {
        overflows = frame.scrollWidth > frame.clientWidth + 1 || frame.scrollHeight > frame.clientHeight + 1;
        more = frame.scrollLeft + frame.clientWidth < frame.scrollWidth - 1 ||
          frame.scrollTop + frame.clientHeight < frame.scrollHeight - 1;
      };
      const resize = new root.ownerDocument.defaultView!.ResizeObserver(check);
      resize.observe(frame);
      frame.addEventListener('scroll', check);
      check();
      return () => {
        if (original[0] !== code.firstChild) code.replaceChildren(...original);
        resize.disconnect();
        frame.removeEventListener('scroll', check);
      };
    });
  }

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
  // Said once, where the request is read.
  const elsewhere = $derived(messages['chat.ask.terminal'][locale]);
  function answer(value?: string) {
    if (!value || block.disabled || !offered || !block.expiresAt || block.expiresAt <= Date.now()) return;
    intent('st-permission-choice', { toolCallId: block.toolCallId, value });
  }
</script>

{#if !block.labels.title}
  <p role="status">{status}</p>
{:else}
  {#key block.id + ':' + offered}
    <div use:guardAnswers={block.disabled} use:inspect>
      {#if question}
        <ChatQuestion compact {locale} title={block.labels.title} questionId={block.id} offerRevision={block.id}
          unavailableReason={offered ? undefined : elsewhere} disabled={block.disabled}
          labels={{ answerOnDevice: offered ? elsewhere : '', ...(pending ? { pending: block.status } : {}) }}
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
          {#if !offered}
            {#if error}<p role="alert">{error}</p>{:else if pending}<p role="status">{status}</p>{/if}
            <p>{block.detail}</p><pre>{first ? value(first) : block.target}</pre>
            {#each block.options ?? [] as option}<p>{text(option.label)}</p>{/each}
          {/if}
        </ChatQuestion>
      {:else}
        <ChatPermissionRequest compact controlled title={block.labels.title}
          toolName={block.toolName === 'unknown' ? labels.unknown : block.toolName}
          approvalId={block.id} toolCallId={block.toolCallId} offerRevision={block.id}
          labels={{ ...(locale === 'fr' ? PERMISSION_LABELS_FR : {}), fallbackAction: offered ? elsewhere : '' }}
          fallbackReason={offered ? undefined : elsewhere}
          {detail}
          reason={offered ? first?.name === 'command' ? undefined : text(first?.name) : block.detail}
          choices={offered ? [
            { choiceId: 'allow-once', effect: 'allow', lifetime: 'once', label: labels.allow, variant: 'primary' },
            { choiceId: 'deny', effect: 'deny', lifetime: 'once', label: labels.deny },
          ] : undefined}
          disabled={block.disabled} {pending} pendingLabel={block.status} {error} expiresAt={block.expiresAt}
          value={applied ? block.chosen : undefined} onchoose={answer}
          outcome={applied ? block.chosen === 'deny' ? 'denied' : 'applied' : undefined}>
          {#if block.labels.more && overflows}
            <span class="more" class:seen={!more}>{block.labels.more}</span>
          {/if}
          <Arguments args={args.slice(1)}/>
        </ChatPermissionRequest>
      {/if}
    </div>
  {/key}
  {#if block.notice}<p>{block.notice}</p>{/if}
  {#if applied}
    <p role="status">{status}</p>

  {/if}
{/if}

<style>
  .more { color: var(--st-semantic-text-secondary); font: var(--remote-chat-detail) var(--st-font-sans); }
  .seen { visibility: hidden; }
  p, pre { margin: .25rem 0; white-space: pre-wrap; overflow-wrap: anywhere; }
  p { font: var(--remote-chat-secondary) var(--st-font-sans); }
  div :global(.st-chatQuestion__stack) { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
