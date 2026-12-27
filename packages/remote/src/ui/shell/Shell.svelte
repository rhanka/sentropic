<script lang="ts">
  import { flushSync } from 'svelte';
  import SharedHeader from '../../../../site-header/src/SharedHeader.svelte';
  import type { SharedHeaderProps, HeaderControls } from '../../../../site-header/src/SharedHeader.svelte.js';
  import PortfolioPane from '@sentropic/chat-ui/pane/PortfolioPane.svelte';
  import type { PortfolioPaneProps } from '@sentropic/chat-ui/pane';
  import Conversation from '../chat/Conversation.svelte';
  import type { ConversationHandle, ConversationSession } from '../chat/contract.ts';
  import type { Locale } from '../i18n/text.ts';

  let { initialLocale }: { initialLocale: Locale } = $props();
  let locale = $state<Locale>(initialLocale);
  let bar = $state.raw<SharedHeaderProps>();
  let controls: HeaderControls | undefined;
  export function header() { return controls; }
  export function setHeader(props: SharedHeaderProps) {
    flushSync(() => { bar = props; });
  }
  let pane = $state.raw<PortfolioPaneProps>();
  let panel: ReturnType<typeof PortfolioPane> | undefined;
  let sections = $state(['portfolios', 'activity']);
  let list: HTMLElement;
  let nodes: HTMLDivElement;
  let body: HTMLElement;
  export function setPane(next?: PortfolioPaneProps) {
    flushSync(() => { pane = next; });
  }
  export function focusSection(target: 'portfolios' | 'activity' | 'search') {
    return panel?.focusSection(target);
  }
  let session = $state.raw<ConversationSession>();
  let handle: ConversationHandle | undefined;
  let container: HTMLDivElement;
  let chrome: HTMLDivElement;
  let workspace: HTMLDivElement;
  let mainPanel: HTMLElement;
  let conversationPanel: HTMLElement;

  export function regions() {
    return { container, chrome, workspace, body, list, nodes, mainPanel, conversation: conversationPanel };
  }
  export function localize(next: Locale) {
    locale = next;
  }
  export function openConversation(next: ConversationSession) {
    flushSync(() => { session = next; });
    if (!handle) throw new Error('Conversation did not register on mount');
    return handle;
  }
  export function closeConversation() {
    flushSync(() => { session = undefined; });
    handle = undefined;
  }
</script>

{#snippet conversation(props: ConversationSession)}
  <Conversation {...props} {locale} ready={(view) => { handle = view; }} />
{/snippet}

<div bind:this={container} class="st-appShell st-appShell--workspace" data-panel-collapse="independent">
  <div bind:this={chrome} class="st-appShell__topChrome">
    {#if bar}<SharedHeader {...bar} bind:this={controls} />{/if}
  </div>
  <div bind:this={workspace} class="st-appShell__body">
    <st-chat-code-workspace bind:this={body} class="st-appShell__body">
      <aside bind:this={list} class="st-appShell__navigationPanel st-navShell" aria-labelledby="session-list-heading">
        <div bind:this={nodes} class="remote-pane">
          {#if pane}
            <PortfolioPane bind:this={panel} {...pane} bind:openSections={sections} />
          {/if}
        </div>
      </aside>
    <main bind:this={mainPanel} class="st-appShell__main st-navShell__body" id="main-panel">
      <section bind:this={conversationPanel} id="conversation" hidden>
        {#key session}
          {#if session}{@render conversation(session)}{/if}
        {/key}
      </section>
    </main>
    </st-chat-code-workspace>
  </div>
</div>
