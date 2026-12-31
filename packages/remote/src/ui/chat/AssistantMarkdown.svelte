<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { markdownHref, type MarkdownPart } from './markdown.ts';
  import { markdownStream } from './markdown-stream.ts';

  let { text, streaming }: { text: string; streaming: boolean } = $props();
  let parts = $state.raw<MarkdownPart[]>([]);
  const stream = markdownStream(value => { parts = value; });
  untrack(() => stream.update(text, streaming));
  $effect(() => stream.update(text, streaming));
  onDestroy(stream.stop);
  /** Links and images without a name show nothing: their line would stay empty. */
  const blank = (part: MarkdownPart): boolean => part.children.length
    ? part.children.every(blank) : part.runs.every(run => !run.text.trim());
  const tags: Record<string, string | undefined> = {
    paragraph: 'p', blockquote: 'blockquote', alert: 'blockquote', strong: 'strong',
    em: 'em', del: 'del', codespan: 'code', sub: 'sub', sup: 'sup',
    thead: 'thead', tbody: 'tbody', tfoot: 'tfoot', tr: 'tr',
    descriptionList: 'dl', descriptionTerm: 'dt', descriptionDetail: 'dd',
  };
</script>

{#snippet content(part: MarkdownPart, linked: boolean)}
  {#if part.children.length}
    {@render renderParts(part.children, linked)}
  {:else}
    {#each part.runs as run}<span data-source-offset={run.offset} data-source-length={run.sourceLength}>{run.text}</span>{/each}
  {/if}
{/snippet}

{#snippet renderParts(items: MarkdownPart[], linked: boolean, topLevel = false)}
  {#each items as part}
    {@const token = part.token}
    {@const type = token.type}
    {#if type === 'heading'}
      <svelte:element this={`h${token.depth}`}>{@render content(part, linked)}</svelte:element>
    {:else if type === 'list'}
      {#if token.ordered}
        <ol start={token.start}>{@render content(part, linked)}</ol>
      {:else}
        <ul>{@render content(part, linked)}</ul>
      {/if}
    {:else if type === 'list_item'}
      <li value={token.value ?? undefined}>
        {#if token.task}<input type="checkbox" disabled checked={token.checked} />{/if}
        {@render content(part, linked)}
      </li>
    {:else if type === 'table'}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div class="table-frame" tabindex="0"><table>{@render content(part, linked)}</table></div>
    {:else if type === 'th' || type === 'td'}
      {#if token.rowspan > 0}
        <svelte:element this={type} rowspan={token.rowspan} colspan={token.colspan}>
          {@render content(part, linked)}
        </svelte:element>
      {/if}
    {:else if type === 'code' || (type === 'math' && !token.isInline)}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <pre tabindex="0"><code>{@render content(part, linked)}</code></pre>
    {:else if type === 'math'}
      <code>{@render content(part, linked)}</code>
    {:else if type === 'image' || type === 'link'}
      {@const href = linked ? undefined : markdownHref(part, document.baseURI)}
      {#if href}
        <a {href} target="_blank" rel="noopener noreferrer">{@render content(part, true)}</a>
      {:else}
        {@render content(part, linked)}
      {/if}
    {:else if type === 'hr'}
      <hr />
    {:else if type === 'br'}
      <br />
    {:else if topLevel && type === 'text' && token.escaped}
      <p>{@render content(part, linked)}</p>
    {:else if type === 'paragraph' && blank(part)}
      <!-- Nothing to show. -->
    {:else if tags[type]}
      <svelte:element this={tags[type]}>{@render content(part, linked)}</svelte:element>
    {:else if type !== 'html' && type !== 'mdx' && type !== 'def'}
      {@render content(part, linked)}
    {/if}
  {/each}
{/snippet}

<div class="markdown st-chatMessage__text" data-markdown>
  {@render renderParts(parts, false, true)}
</div>

<style>
  .markdown { min-inline-size: 0; max-inline-size: 100%; }
  .markdown :global(:is(p, h1, h2, h3, h4, h5, h6, ul, ol, blockquote, pre, dl, hr)), .table-frame {
    margin-block: 0 var(--st-spacing-1);
  }
  .markdown > :global(:last-child) { margin-block-end: 0; }
  .markdown :global(ul), .markdown :global(ol) { padding-inline-start: var(--st-spacing-4); }
  .markdown :global(ul) { list-style: disc; }
  .markdown :global(ol) { list-style: decimal; }
  .markdown :global(a) { color: var(--st-component-link-text); text-decoration: underline; }
  .markdown :global(blockquote) {
    margin-inline: 0; border-inline-start: var(--st-borderWidth-thin) solid var(--st-semantic-border-strong);
    padding-inline: var(--st-spacing-2); color: var(--st-semantic-text-secondary);
  }
  .markdown :global(pre), .table-frame {
    max-inline-size: 100%; overflow-x: auto; overscroll-behavior-inline: contain;
    background: var(--st-semantic-surface-subtle); border-radius: var(--st-radius-md);
  }
  .markdown :global(pre:focus-visible), .table-frame:focus-visible {
    outline: 2px solid var(--st-semantic-border-interactive); outline-offset: -2px;
  }
  .markdown :global(pre) {
    background: var(--st-semantic-surface-default);
    border: var(--st-borderWidth-thin) solid var(--st-semantic-border-subtle);
  }
  .markdown :global(pre > code) {
    display: block; inline-size: max-content; padding: var(--st-spacing-2);
    white-space: pre; overflow-wrap: normal; word-break: normal;
  }
  .markdown :global(table) { border-collapse: collapse; white-space: nowrap; word-break: normal; }
  .markdown :global(th), .markdown :global(td) {
    border: var(--st-borderWidth-thin) solid var(--st-semantic-border-subtle);
    padding: var(--st-spacing-1) var(--st-spacing-2); text-align: start;
  }
</style>
