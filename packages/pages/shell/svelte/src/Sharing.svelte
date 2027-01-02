<script lang="ts">
  import { onMount, tick, type Component, type ComponentProps, type Snippet } from 'svelte';
  import { Trash2, X } from '@lucide/svelte';
  import { Alert, Avatar, Button, Combobox, IconButton, Modal, Select, Tag, type ComboboxOption } from '@sentropic/design-system-svelte';
  import { normalizeEmail } from '../../../core/src/email.ts';
  import { publicAccessCopy as copy } from '../../../core/src/public-access-copy.ts';
  import type { PageAccessChange, PageAccessEntry, SharePerson, ShareRole } from '../../../core/src/ports/pages.ts';
  import { pageError, pageVisibility, sharing } from './api.ts';
  import { locale, translate } from './locale.ts';
  import GeneralAccess from './GeneralAccess.svelte';
  import PublicAccessDialog from './PublicAccessDialog.svelte';
  import { accessChoice, ownerAccess, type AccessRequest, type VisibilityData } from './public-access.ts';

  // These props extend the pinned Combobox at build time.
  const DirectoryCombobox = Combobox as Component<ComponentProps<typeof Combobox> & {
    filterOptions: boolean;
    optionContent: Snippet<[ComboboxOption]>;
  }, {}, 'value'>;

  type Recipient = { email: string } | { userRef: string };
  type Suggestion = ComboboxOption & { detail: string; confirmation?: string; recipient: Recipient };
  let { pageId, title, author, owner, onclose, moderation = false }: {
    pageId: string;
    title: string;
    author?: string;
    owner?: { emailHint: string; isYou: boolean };
    onclose: () => void;
    moderation?: boolean;
  } = $props();

  let input = $state('');
  let selected = $state<Suggestion>();
  let addRole = $state<ShareRole>('commenter');
  let lookup = $state<{ query: string; people: SharePerson[] }>();
  let access = $state<PageAccessEntry[]>([]);
  let busy = $state(false);
  let error = $state('');
  let lookupError = $state('');
  let copied = $state(false);
  let visibility = $state<VisibilityData>();
  let visibilityLoaded = $state(false);
  let accessRequest = $state<AccessRequest>();
  let visibilityOpener: HTMLElement | undefined;

  const query = $derived(input.trim());
  const email = $derived(normalizeEmail(query));
  const recipient = $derived(selected?.label === input ? selected.recipient : undefined);
  const searching = $derived(!selected && (email || (!query.includes('@') && query.length >= 2 && query.length <= 120)));
  const people = $derived(lookup?.query === query ? lookup.people : undefined);
  const exactEmailRequired = $derived($translate(
    'Saisis l’adresse e-mail exacte pour confirmer.', 'Enter the exact email address to confirm.',
  ));
  const ambiguousEmail = $derived($translate(
    'Cette adresse e-mail correspond à plusieurs comptes.', 'This email address matches multiple accounts.',
  ));
  const options = $derived.by((): Suggestion[] => {
    if (!people || selected) return [];
    if (!people.length && email) {
      return [{
        value: 'invite', label: $translate(`Inviter ${query}`, `Invite ${query}`), recipient: { email },
        detail: $translate(
          "Pas encore de compte Sentropic : son accès s'active à sa première connexion avec cette adresse.",
          'No Sentropic account yet: access starts when they first sign in with this address.',
        ),
      }];
    }
    return people.map((person) => {
      const confirmation = email ? (people.length > 1 ? ambiguousEmail : undefined)
        : person.requiresEmail ? exactEmailRequired : undefined;
      return {
        value: person.userRef, label: person.displayName, detail: person.emailHint, confirmation,
        disabled: !!confirmation, recipient: email ? { email } : { userRef: person.userRef },
      };
    });
  });

  function lookupMessage(cause: unknown, fallback: string) {
    return pageError(cause, fallback, {
      unauthorized: $translate(...copy.sessionExpired),
      invalid_email: $translate('Saisis une adresse e-mail valide.', 'Enter a valid email address.'),
      person_not_shareable: $translate('Impossible d’identifier ce compte. Saisis son adresse e-mail exacte.', 'Could not identify this account. Enter its exact email address.'),
      rate_limited: $translate('Trop de recherches. Réessaie plus tard.', 'Too many searches. Try again later.'),
    }, $locale);
  }

  $effect(() => {
    if (selected && !recipient) selected = undefined;
  });

  $effect(() => {
    const q = query;
    lookup = undefined;
    lookupError = '';
    if (moderation || !searching) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const results = await sharing.lookupPeople(pageId, q, controller.signal);
        if (!controller.signal.aborted) lookup = { query: q, people: results };
      } catch (cause) {
        if (!controller.signal.aborted) lookupError = lookupMessage(cause, $translate('La recherche a échoué.', 'Search failed.'));
      }
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  });

  async function run(action: () => Promise<void>, fallback: string) {
    if (busy) return;
    busy = true;
    error = '';
    try {
      await action();
    } catch (cause) {
      error = lookupMessage(cause, fallback);
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    void run(async () => { access = await sharing.listAccess(pageId); }, $translate('Impossible de charger les accès.', 'Access could not be loaded.'));
    if (moderation || !owner?.isYou) return;
    const controller = new AbortController();
    void pageVisibility(pageId, undefined, controller.signal).then((data) => {
      if (!controller.signal.aborted) visibility = data;
    }, () => {}).finally(() => {
      if (!controller.signal.aborted) visibilityLoaded = true;
    });
    return () => controller.abort();
  });

  $effect(() => {
    if (accessRequest || visibility?.publicState !== 'waiting') return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      timer = setTimeout(async () => {
        const current = await pageVisibility(pageId, undefined, controller.signal).catch(() => undefined);
        if (controller.signal.aborted) return;
        if (current) visibility = current;
        else schedule();
      }, 2500);
    }
    schedule();
    return () => { clearTimeout(timer); controller.abort(); };
  });

  function requestAccess(choice: AccessRequest, opener: HTMLElement) {
    visibilityOpener = opener;
    accessRequest = choice;
  }

  async function closeAccess() {
    const opener = visibilityOpener;
    const select = opener?.closest('.access-general')?.querySelector('select');
    accessRequest = undefined;
    await tick();
    (opener?.isConnected ? opener : select)?.focus({ preventScroll: true });
  }

  // Select from the list the user actually saw: writing the chosen label into the
  // input invalidates `options` (the lookup no longer matches the query), whatever
  // order the pinned Combobox notifies in.
  let shownOptions: Suggestion[] = [];
  $effect(() => { shownOptions = options; });

  function selectRecipient(value: string) {
    selected = shownOptions.find((option) => option.value === value && !option.disabled);
  }

  function change(change: PageAccessChange, resetRecipient = false) {
    void run(async () => {
      await sharing.setAccess(pageId, change);
      if (resetRecipient) {
        selected = undefined;
        input = '';
        addRole = 'commenter';
      }
      access = await sharing.listAccess(pageId);
    }, $translate('Impossible de modifier le partage.', 'Sharing could not be updated.'));
  }

  function share(event: SubmitEvent) {
    event.preventDefault();
    if (recipient) change({ ...recipient, role: addRole }, true);
  }

  function updateRole(entry: PageAccessEntry, event: Event & { currentTarget: HTMLSelectElement }) {
    const role = event.currentTarget.value;
    // Keep showing the saved role until the new value is confirmed.
    event.currentTarget.value = entry.role;
    if (role === 'viewer' || role === 'commenter') change({ grantId: entry.grantId, role });
  }

  async function copyLink() {
    copied = false;
    error = '';
    try {
      await navigator.clipboard.writeText(new URL(location.pathname, location.origin).href);
      copied = true;
    } catch {
      error = $translate('Impossible de copier le lien.', 'The link could not be copied.');
    }
  }
</script>

{#snippet roles()}
  <option value="viewer">{$translate('Lecteur', 'Viewer')}</option>
  <option value="commenter">{$translate('Commentateur', 'Commenter')}</option>
{/snippet}

<Modal open class={moderation ? "share-dialog pages-modal pages-access" : "share-dialog"} title={moderation ? $translate(`Gérer les accès à « ${title} »`, `Manage access to “${title}”`) :
  $translate(`Partager « ${title} »`, `Share “${title}”`)}
  closeLabel={$translate('Fermer', 'Close')} inert={!!accessRequest} aria-hidden={accessRequest ? true : undefined} {onclose}>
  <div class="share-body">
    {#if !moderation}
    <form class="share-form" onsubmit={share}>
      <DirectoryCombobox
        class="share-search"
        aria-label={$translate('Nom ou e-mail', 'Name or email')}
        placeholder={$translate('Nom ou e-mail', 'Name or email')}
        clearLabel={$translate('Effacer', 'Clear')}
        listLabel={$translate('Résultats de recherche', 'Search results')}
        noResultsLabel={lookupError || (searching && !people ? $translate('Recherche…', 'Searching…')
          : selected ? selected.label : $translate('Aucun résultat.', 'No results.'))}
        autocomplete="off"
        maxlength={254}
        disabled={busy}
        bind:value={input}
        {options}
        filterOptions={false}
        onchange={selectRecipient}
      >
        {#snippet optionContent(option)}
          {@const suggestion = options.find(({ value }) => value === option.value)}
          <span>{option.label}</span>
          {#if suggestion?.detail}<span class="share-detail">{suggestion.detail}</span>{/if}
          {#if suggestion?.confirmation}<span class="share-detail">{suggestion.confirmation}</span>{/if}
        {/snippet}
      </DirectoryCombobox>
      <Select aria-label={$translate('Rôle à attribuer', 'Role to grant')} disabled={busy} bind:value={addRole}>
        {@render roles()}
      </Select>
      <Button type="submit" disabled={busy || !recipient}>{$translate('Partager', 'Share')}</Button>
    </form>
    {/if}

    {#if error}<Alert tone="error" title={error} />{/if}
    <section aria-labelledby="share-access-label">
      <h3 class="share-access-label" id="share-access-label">{$translate('Accès', 'Access')}</h3>
      <ul class="access-list" data-alone={!access.length ? '' : undefined} role="list" aria-labelledby="share-access-label">
        {#if owner && author}
        <li>
          <Avatar name={author} shape="circle" aria-hidden="true" />
          <div>
            <span>{author}{owner.isYou ? ` ${$translate('(toi)', '(you)')}` : ''}</span>
            {#if owner.emailHint}<span class="share-detail">{owner.emailHint}</span>{/if}
          </div>
          <Tag class="share-owner-role">{$translate('Propriétaire', 'Owner')}</Tag>
        </li>
        {/if}
        {#each access as entry (entry.grantId)}
          {@const name = entry.pending ? $translate('Invité', 'Guest') : entry.displayName}
          {@const identity = entry.pending ? entry.emailHint : name}
          <li>
            <Avatar name={name} shape="circle" aria-hidden="true" />
            <div>
              <span>{name}{entry.pending ? ` · ${$translate('en attente de première connexion', 'awaiting first sign-in')}` : ''}</span>
              {#if entry.emailHint}<span class="share-detail">{entry.emailHint}</span>{/if}
            </div>
            {#if moderation}
              {#if entry.role === 'commenter'}
                <Button size="sm" variant="secondary" disabled={busy}
                  aria-label={$translate('Passer en lecteur', 'Change to viewer')}
                  onclick={() => change({ grantId: entry.grantId, role: 'viewer' })}>
                  {$translate('Lecteur', 'Viewer')}
                </Button>
              {:else}
                <Tag>{$translate('Lecteur', 'Viewer')}</Tag>
              {/if}
            {:else}
              <Select size="sm" aria-label={$translate(`Rôle de ${identity}`, `Role for ${identity}`)} value={entry.role}
                disabled={busy} onchange={(event) => updateRole(entry, event)}>
                {@render roles()}
              </Select>
            {/if}
            {#if moderation}
              <IconButton class="pages-access-remove" variant="secondary" disabled={busy} onclick={() => change({ revoke: entry.grantId })}
                aria-label={$translate(`Retirer ${identity}`, `Remove ${identity}`)}><Trash2 size={16} aria-hidden="true" /></IconButton>
            {:else}
              <IconButton size="sm" class="share-remove" variant="ghost" disabled={busy} onclick={() => change({ revoke: entry.grantId })}
                aria-label={$translate(`Retirer ${identity}`, `Remove ${identity}`)}><X size={16} aria-hidden="true" /></IconButton>
            {/if}
          </li>
        {/each}
        {#if !moderation && visibility && ownerAccess(visibility)}
          <GeneralAccess access={visibility} request={accessRequest} onrequest={requestAccess} />
        {/if}
      </ul>
    </section>
  </div>
  {#snippet footer()}
    <div class="share-footer">
      {#if !moderation}
        <p class="field-hint">{$translate('Copie le lien de cette page pour le partager.', 'Copy this page’s link to share it.')}</p>
        {#if (!owner?.isYou || visibilityLoaded) && accessChoice(visibility) === 'private' && !accessRequest}
          <p class="field-hint">{$translate('Seules les personnes listées peuvent ouvrir ce lien.', 'Only the people listed can open this link.')}</p>
        {/if}
        <Button variant="secondary" aria-label={$translate('Copier le lien', 'Copy link')}
          onclick={copyLink}>{$translate('Copier', 'Copy')}</Button>
        {#if copied}<p class="field-hint" role="status">{$translate('Lien copié.', 'Link copied.')}</p>{/if}
      {/if}
    </div>
  {/snippet}
</Modal>

{#if accessRequest}
  <PublicAccessDialog {pageId} {title} request={accessRequest} onclose={closeAccess} onupdate={(data) => { visibility = data; }} />
{/if}
