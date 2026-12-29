<script lang="ts">
  import { flushSync, untrack } from 'svelte';
  import { ChevronRight, Layers, ListChecks, Search } from '@lucide/svelte';
  import { NavRail, PaneSign } from '@sentropic/design-system-svelte';
  import type { Navigation, Shortcut } from './Shell.svelte.js';
  import SharedHeader from '../../../../site-header/src/SharedHeader.svelte';
  import type { SharedHeaderProps, HeaderControls } from '../../../../site-header/src/SharedHeader.svelte.js';
  import PortfolioPane from '@sentropic/chat-ui/pane/PortfolioPane.svelte';
  import type { PaneItem, PortfolioPaneProps } from '@sentropic/chat-ui/pane';
  import Conversation from '../chat/Conversation.svelte';
  import type { ConversationHandle, ConversationSession } from '../chat/contract.ts';
  import type { Locale } from '../i18n/text.ts';
  import { nameGroups } from '../catalogue/below.ts';

  let { initialLocale }: { initialLocale: Locale } = $props();
  let locale = $state<Locale>(untrack(() => initialLocale));
  let bar = $state.raw<SharedHeaderProps>();
  let controls = $state.raw<HeaderControls>();
  export function header() { return controls; }
  export function setHeader(props: SharedHeaderProps) {
    flushSync(() => { bar = props; });
  }
  let navigation = $state.raw<Navigation>();
  let rail = $state.raw<ReturnType<typeof NavRail>>();
  export function navigate(next: Navigation) {
    if (navigation && navigation.drawer === next.drawer && navigation.rail === next.rail &&
        navigation.waiting === next.waiting && navigation.portfolios === next.portfolios) return;
    flushSync(() => { navigation = next; });
  }
  export function returnToRail(target: Shortcut) { rail?.focusItem(target); }
  let pane = $state.raw<PortfolioPaneProps>();
  let panel = $state.raw<ReturnType<typeof PortfolioPane>>();
  let sections = $state(['portfolios']);
  /** What waits for the person, and where: its portfolio, then its repository. */
  function requests(nodes: PaneItem[], place = ''): (PaneItem & { place: string })[] {
    return nodes.flatMap(node => [
      ...(node.kind === 'agent' && node.canOpen && node.own === 'awaiting' ? [{ ...node, place }] : []),
      ...requests(node.children, node.kind === 'portfolio' ? node.label : node.kind === 'workspace' && place ? place + ' › ' + node.label : place),
    ]);
  }
  let catalogue = $state.raw<PaneItem[]>([]);
  const pending = $derived(requests(catalogue));
  const shortcuts = $derived(navigation ? [
    { label: navigation.portfolios, icon: Layers, mobileBar: true, phoneOnly: true, popup: 'dialog' as const,
      onclick: () => navigation?.show('portfolios') },
    ...(pending.length ? [{ label: navigation.activity, icon: ListChecks, mobileBar: true, phoneOnly: true, popup: 'dialog' as const,
      indicator: navigation.waiting, onclick: () => navigation?.show('activity') }] : []),
  ] : []);
  let list: HTMLElement;
  let nodes: HTMLDivElement;
  let body: HTMLElement;
  export function setPane(next?: PortfolioPaneProps, visible: PaneItem[] = []) {
    const hadRequests = pending.length > 0;
    flushSync(() => {
      pane = next;
      catalogue = visible;
      const hasRequests = pending.length > 0;
      if (hasRequests !== hadRequests) {
        sections = hasRequests ? [...sections, 'activity'] : sections.filter(id => id !== 'activity');
      }
    });
  }
  // The pane is drawn again for a drawer, a rail or a section that opens: its lines then have their names alone.
  $effect(() => {
    void [navigation, sections];
    if (pane && nodes) nameGroups(nodes, pane.nodes, pane.expanded ?? [], locale);
  });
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

{#snippet search()}<Search size={16} aria-hidden="true" />{/snippet}
{#snippet portfolios()}<Layers size={16} aria-hidden="true" />{/snippet}
{#snippet activity()}<ListChecks size={16} aria-hidden="true" />{/snippet}
{#snippet signal()}<PaneSign compact state="halted" labels={{ halted: navigation?.waiting }}/>{/snippet}

{#snippet decisions()}
  {#each pending as item (item.key)}
    <button type="button" class="remote-request" onclick={() => pane?.onOpenConversation?.(item.key)}>
      <PaneSign compact state="halted" labels={{ halted: navigation?.waiting }}/>
      <span>{[item.role, item.label].filter(Boolean).join(' · ')}{#if item.place}<small>{item.place}</small>{/if}</span>
      <ChevronRight size={14} aria-hidden="true" />
    </button>
  {/each}
{/snippet}

{#snippet conversation(props: ConversationSession)}
  <Conversation {...props} {locale} ready={(view) => { handle = view; }} />
{/snippet}

<div bind:this={container} class="st-appShell st-appShell--workspace" data-panel-collapse="independent">
  <div bind:this={chrome} class="st-appShell__topChrome">
    {#if bar}<SharedHeader {...bar} services={shortcuts} bind:this={controls} />{/if}
  </div>
  <div bind:this={workspace} class="st-appShell__body">
    <st-chat-code-workspace bind:this={body} class="st-appShell__body">
      {#if navigation?.rail}
        <NavRail bind:this={rail} iconOnly label={navigation.portfolios}
          items={[
            { id: 'search', label: navigation.search, icon: search },
            { id: 'portfolios', label: navigation.portfolios, icon: portfolios },
            ...(pending.length ? [{ id: 'activity', label: navigation.activity, icon: activity, description: navigation.waiting,
              indicator: signal }] : []),
          ]}
          onItemSelect={id => navigation?.show(id as Shortcut)} />
      {/if}
      <aside bind:this={list} class="st-appShell__navigationPanel st-navShell" aria-labelledby="session-list-heading">
        <div bind:this={nodes} class="remote-pane" class:noRequests={!pending.length}>
          {#if pane && !navigation?.rail}
            {#key navigation?.drawer}
            <PortfolioPane bind:this={panel} {...pane} answerPanel={decisions} bind:openSections={sections}
              layout={navigation?.drawer ? 'drawer' : 'rail'} onClose={navigation?.close}
              onDrawerClose={navigation?.close} />
            {/key}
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
