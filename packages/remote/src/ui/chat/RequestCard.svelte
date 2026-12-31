<script lang="ts">
  import { untrack } from 'svelte';
  import { ChatPermissionRequest, ChatQuestion, PERMISSION_LABELS_FR } from '@sentropic/design-system-svelte';
  import type { ChatQuestionIntent } from '@sentropic/design-system-svelte';
  import type { ChatArgument } from '../ds/contract.ts';
  import { messages } from '../i18n/messages.ts';
  import type { Locale } from '../i18n/text.ts';
  import { guardAnswers } from './gesture.ts';
  import { chosenIn, questionFields, readable as text, receiptOf, selections, unanswered } from './questions.ts';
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
  // What the last tap lacked. The form stays locked until it is told something else than at that tap.
  let lacking = $state<string>();
  const error = $derived(!applied && !pending ? lacking ?? status : undefined);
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

  const groups = $derived(block.questions ?? []);
  // All the answers leave in one record of 8,192 bytes. A character takes four of them at most.
  const limits = $derived({ selections: 16, characters: Math.floor(1_600 / (groups.length || 1)) });
  function value(arg?: ChatArgument) {
    if (!arg) return '';
    return 'text' in arg ? text(arg.text) : arg.lines.map(line => text(line.text)).join('\n');
  }
  // Said once, where the request is read.
  const elsewhere = $derived(messages['chat.ask.terminal'][locale]);
  function nameDecline(root: HTMLElement) {
    $effect(() => {
      if (question && offered && !applied) {
        root.querySelector('button[data-action-kind=decline]')
          ?.setAttribute('aria-label', messages['chat.answer.cancelLabel'][locale]);
      }
    });
  }
  function answer(value?: string) {
    if (!value || block.disabled || !offered || !block.expiresAt || block.expiresAt <= Date.now()) return;
    intent('st-permission-choice', { toolCallId: block.toolCallId, value });
  }
  function writeAlternative(event: Event) {
    const field = event.target as HTMLTextAreaElement;
    if (field.tagName !== 'TEXTAREA' || !field.value.trim()) return;
    const alternative = field.closest('[data-field-id^="words-"]');
    const radio = alternative?.previousElementSibling?.querySelector<HTMLInputElement>('input[type=radio]:checked');
    if (!radio || radio.disabled) return;
    // Send the change through ChatQuestion so the visible choice and its answer agree.
    radio.checked = false;
    radio.dispatchEvent(new radio.ownerDocument.defaultView!.Event('change', { bubbles: true }));
  }
  function reply({ kind, answers = [] }: ChatQuestionIntent) {
    if (kind === 'decline') return answer('deny');
    // Blanks alone are no text.
    const given = answers.filter(entry => entry.type !== 'text' || entry.text.trim());
    const chosen = selections(groups, given, limits);
    if (chosen) answer(JSON.stringify(chosen));
    else lacking = labels.each.replace('{header}', () => text(unanswered(groups, given)[0]?.header));
  }
</script>

{#if !block.labels.title}
  <p role="status">{status}</p>
{:else}
  {#key block.id + ':' + offered}
    <div use:guardAnswers={block.disabled} use:inspect use:nameDecline onsubmitcapture={() => lacking = undefined}>
      {#if question}
        <ChatQuestion compact {locale} title={block.labels.title} questionId={block.id} offerRevision={block.id}
          unavailableReason={offered ? undefined : elsewhere} disabled={block.disabled}
          oninput={writeAlternative}
          labels={{ answerOnDevice: offered && !pending && !applied ? elsewhere : '', optional: '', ...(pending ? { pending: block.status } : {}) }}
          {pending} {error} expiresAt={block.expiresAt}
          fields={offered ? questionFields(groups, limits, labels.alternative, labels.several) : undefined}
          actions={offered ? [{ actionId: 'submit', kind: 'submit', label: messages['confirmation.confirm'][locale], variant: 'primary' },
            { actionId: 'deny', kind: 'decline', label: messages['confirmation.cancel'][locale] }] : undefined}
          answers={applied && block.chosen ? block.chosen === 'deny'
            ? [{ fieldId: 'choice-0', type: 'text', text: messages['chat.answer.none'][locale] }]
            : receiptOf(chosenIn(groups, block.chosen) ?? []) : undefined}
          outcome={applied ? 'applied' : undefined} onanswer={reply}>
          {#if !offered}
            {#if error}<p role="alert">{error}</p>{:else if pending}<p role="status">{status}</p>{/if}
            {#if first}<div class="told"><Arguments {args}/></div>{:else}<p class="prompt">{block.detail}</p><pre class="options">{block.target}</pre>{/if}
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
  /* A fieldset would lay out the blanks of its markup as empty rows. Its texts keep theirs. */
  div :global(fieldset.st-chatQuestion__stack) { white-space: normal; }
  div :global(fieldset.st-chatQuestion__stack > *) { white-space: pre-wrap; }
  .prompt { font: 600 var(--remote-chat-message) var(--st-font-sans); }
  :global(#conversation) .options { font: var(--remote-chat-message) var(--st-font-sans); }
</style>
