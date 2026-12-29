<script lang="ts">
  import { onMount, tick, type Component, type ComponentProps, type Snippet } from 'svelte';
  import { Alert, Avatar, Button, Combobox, Modal, Select, Tag, type ComboboxOption } from '@sentropic/design-system-svelte';
  import { normalizeEmail } from '../../../core/src/email.ts';
  import type { PageAccessChange, PageAccessEntry, SharePerson, ShareRole } from '../../../core/src/ports/pages.ts';
  import { pageError, requestCode, requestStatus, sharing } from './api.ts';
  import { locale, translate } from './locale.ts';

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
  let status = $state('');
  let refreshWarning = $state<{ message: string; afterRefresh?: () => void }>();
  let removal = $state<string>();
  let body: HTMLDivElement | undefined;

  const query = $derived(input.trim());
  const email = $derived(normalizeEmail(query));
  const picked = $derived(selected?.label === input ? selected : undefined);
  const recipient = $derived(picked?.recipient ?? (email ? { email } : undefined));
  const searching = $derived(!picked && !query.includes('@') && query.length >= 2 && query.length <= 120);
  const people = $derived(lookup?.query === query ? lookup.people : undefined);
  const collator = $derived(new Intl.Collator($locale));
  const orderedAccess = $derived([...access].sort((a, b) =>
    collator.compare(a.displayName || a.emailHint, b.displayName || b.emailHint) || a.grantId.localeCompare(b.grantId)));
  const exactEmailRequired = $derived($translate(
    'Saisissez l’adresse e-mail exacte pour confirmer.', 'Enter the exact email address to confirm.',
  ));
  const inviteDetail = $derived($translate(
    "La page ne s'ouvre qu'avec cette adresse.", 'The page opens only with this address.',
  ));
  const options = $derived.by((): Suggestion[] => {
    if (picked) return [];
    if (email) return [{ value: email, label: query, recipient: { email }, detail: inviteDetail }];
    return (people ?? []).map((person) => ({
      value: person.userRef, label: person.displayName, detail: person.emailHint,
      confirmation: person.requiresEmail ? exactEmailRequired : undefined,
      disabled: !!person.requiresEmail, recipient: { userRef: person.userRef },
    }));
  });

  function lookupMessage(cause: unknown, fallback: string) {
    return pageError(cause, fallback, {
      invalid_email: $translate('Saisissez une adresse e-mail valide.', 'Enter a valid email address.'),
      person_not_shareable: $translate("Impossible d'ajouter cette personne.", 'This person could not be added.'),
      rate_limited: $translate('Trop de recherches. Réessayez plus tard.', 'Too many searches. Try again later.'),
    });
  }

  $effect(() => {
    if (selected && !picked) selected = undefined;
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
    status = '';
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
  });

  async function refreshAccess(warning?: NonNullable<typeof refreshWarning>) {
    try {
      access = await sharing.listAccess(pageId);
    } catch {
      if (warning) refreshWarning = warning;
      return false;
    }
    refreshWarning = undefined;
    if (removal && !access.some((entry) => entry.grantId === removal)) removal = undefined;
    warning?.afterRefresh?.();
    return true;
  }

  async function retryRefresh(event: MouseEvent & { currentTarget: HTMLButtonElement }) {
    const button = event.currentTarget;
    const warning = refreshWarning;
    if (!warning) return;
    await run(async () => { await refreshAccess(warning); }, warning.message);
    await tick();
    if (refreshWarning) button.focus();
    else body?.querySelector<HTMLElement>('.share-access-label')?.focus();
  }

  function selectRecipient(value: string) {
    selected = options.find((option) => option.value === value && !option.disabled);
  }

  function focusAccess() {
    body?.querySelector<HTMLElement>('.share-search input, .share-access-label')?.focus();
  }

  function shareStatus(name: string, address: string | undefined, changed: boolean | undefined, requestedRole?: ShareRole) {
    const given = $translate(`Accès donné à ${name}.`, `Access given to ${name}.`);
    if (changed) return given;
    if (address && !/[*•]/u.test(address)) {
      const matchesAddress = (label: string) => normalizeEmail(label) === address;
      if (owner && matchesAddress(owner.emailHint)) {
        return changed === undefined ? undefined
          : $translate(`Rôle actuel de ${name} : Propriétaire.`, `Current role for ${name}: Owner.`);
      }
      const matches = access.filter((entry) => matchesAddress(entry.emailHint || entry.displayName));
      if (matches.length === 1) {
        const [entry] = matches;
        if (changed === undefined) return entry.role === requestedRole ? given : undefined;
        return entry.role === 'viewer'
          ? $translate(`Rôle actuel de ${name} : Lecteur.`, `Current role for ${name}: Viewer.`)
          : $translate(`Rôle actuel de ${name} : Commentateur.`, `Current role for ${name}: Commenter.`);
      }
    }
    if (changed !== undefined) {
      return $translate('Partage enregistré. Consultez le rôle actuel dans la liste.', 'Sharing saved. Check the current role in the list.');
    }
  }

  async function writeAccess(change: PageAccessChange, name: string) {
    const revoking = 'revoke' in change;
    const failure = revoking
      ? $translate("Impossible de retirer l'accès.", 'Access could not be removed.')
      : $translate('Impossible de modifier le partage.', 'Sharing could not be updated.');
    const address = 'email' in change ? change.email : undefined;
    await run(async () => {
      let changed: boolean;
      try {
        changed = await sharing.setAccess(pageId, change);
      } catch (cause) {
        const refreshed = await refreshAccess();
        const grantId = revoking ? change.revoke : 'grantId' in change ? change.grantId : undefined;
        const entry = access.find((row) => row.grantId === grantId);
        if (refreshed && grantId && !entry) {
          status = $translate('Cet accès était déjà retiré.', 'This access was already removed.');
        } else if (refreshed && entry && !revoking) {
          status = entry.role === 'viewer' ? $translate('Rôle actuel : Lecteur.', 'Current role: Viewer.')
            : $translate('Rôle actuel : Commentateur.', 'Current role: Commenter.');
        } else {
          status = refreshed && 'email' in change ? shareStatus(name, address, undefined, change.role) ?? '' : '';
          if (!status) error = !refreshed && revoking && requestStatus(cause) !== 401
            ? $translate("Le retrait n'a pas pu être confirmé. Réessayez.", 'The removal could not be confirmed. Try again.')
            : requestCode(cause) === 'page_not_found' ? failure : lookupMessage(cause, failure);
        }
        return;
      }
      if (revoking) {
        removal = undefined;
        access = access.filter((entry) => entry.grantId !== change.revoke);
        status = $translate(`Accès retiré à ${name}.`, `Access removed for ${name}.`);
      } else if ('grantId' in change) {
        access = access.map((entry) => entry.grantId === change.grantId ? { ...entry, role: change.role } : entry);
      } else {
        selected = undefined;
        input = '';
        addRole = 'commenter';
      }
      await refreshAccess({
        message: revoking
          ? $translate("L'accès est retiré, mais la liste n'a pas pu être actualisée.", 'Access is removed, but the list could not be refreshed.')
          : $translate("L'accès est enregistré, mais la liste n'a pas pu être actualisée.", 'The access is saved, but the list could not be refreshed.'),
        afterRefresh: revoking || 'grantId' in change ? undefined : () => { status = shareStatus(name, address, changed) ?? ''; },
      });
    }, failure);
  }

  async function change(change: Exclude<PageAccessChange, { revoke: string }>, control?: HTMLElement) {
    if (busy) return;
    await writeAccess(change, query);
    await tick();
    if (control?.isConnected) control.focus();
    else if ('grantId' in change && removal === change.grantId) body?.querySelector<HTMLButtonElement>('.share-keep')?.focus();
    else {
      const remove = 'grantId' in change ? removeButton(change.grantId) : undefined;
      if (remove) remove.focus();
      else focusAccess();
    }
  }

  function share(event: SubmitEvent) {
    event.preventDefault();
    if (recipient) void change({ ...recipient, role: addRole });
  }

  function updateRole(entry: PageAccessEntry, event: Event & { currentTarget: HTMLSelectElement }) {
    const role = event.currentTarget.value;
    // Keep showing the saved role until the new value is confirmed.
    event.currentTarget.value = entry.role;
    if (role === 'viewer' || role === 'commenter') void change({ grantId: entry.grantId, role }, event.currentTarget);
  }

  function removeButton(grantId?: string) {
    return Array.from(body?.querySelectorAll<HTMLButtonElement>('button[data-remove]') ?? [])
      .find((button) => button.dataset.remove === grantId);
  }

  async function askToRemove(grantId: string) {
    removal = grantId;
    await tick();
    body?.querySelector<HTMLButtonElement>('.share-keep')?.focus();
  }

  async function keepAccess(grantId: string) {
    removal = undefined;
    await tick();
    removeButton(grantId)?.focus();
  }

  async function removeAccess(grantId: string, name: string) {
    if (busy) return;
    const next = orderedAccess[orderedAccess.findIndex((entry) => entry.grantId === grantId) + 1]?.grantId;
    await writeAccess({ revoke: grantId }, name);
    await tick();
    if (removal === grantId) body?.querySelector<HTMLButtonElement>('.share-confirm')?.focus();
    else (removeButton(next) ?? body?.querySelector<HTMLElement>('.share-search input, .share-access-label'))?.focus();
  }

  async function copyLink() {
    status = '';
    error = '';
    try {
      await navigator.clipboard.writeText(new URL(location.pathname, location.origin).href);
      status = $translate('Lien copié.', 'Link copied.');
    } catch {
      error = $translate('Impossible de copier le lien.', 'The link could not be copied.');
    }
  }
</script>

{#snippet roles()}
  <option value="viewer">{$translate('Lecteur', 'Viewer')}</option>
  <option value="commenter">{$translate('Commentateur', 'Commenter')}</option>
{/snippet}

<Modal open class="share-dialog" title={moderation ? $translate(`Gérer les accès à « ${title} »`, `Manage access to “${title}”`) :
  $translate(`Partager « ${title} »`, `Share “${title}”`)}
  closeLabel={$translate('Fermer', 'Close')} {onclose}>
  <div class="share-body" bind:this={body}>
    {#if !moderation}
    <form class="share-form" onsubmit={share}>
      <DirectoryCombobox
        class="share-search"
        aria-label={$translate('Nom ou e-mail', 'Name or email')}
        placeholder={$translate('Nom ou e-mail', 'Name or email')}
        clearLabel={$translate('Effacer', 'Clear')}
        listLabel={$translate('Résultats de recherche', 'Search results')}
        noResultsLabel={lookupError || (searching && !people ? $translate('Recherche…', 'Searching…')
          : picked ? picked.label : !query || query.includes('@')
            ? $translate('Saisissez un nom ou une adresse e-mail complète.', 'Enter a name or a complete email address.')
            : $translate('Aucun résultat.', 'No results.'))}
        autocomplete="off"
        maxlength={254}
        disabled={busy}
        bind:value={input}
        {options}
        filterOptions={false}
        onselect={selectRecipient}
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
      <h3 class="share-access-label" id="share-access-label" tabindex="-1">{$translate('Accès', 'Access')}</h3>
      <ul class="access-list" role="list" aria-labelledby="share-access-label">
        {#if owner && author}
        <li>
          <Avatar name={author} shape="circle" aria-hidden="true" />
          <div class="share-identity">
            <span>{author}{owner.isYou ? ` ${$translate('(vous)', '(you)')}` : ''}</span>
            {#if owner.emailHint}<span class="share-detail">{owner.emailHint}</span>{/if}
          </div>
          <Tag class="share-role share-owner-role">{$translate('Propriétaire', 'Owner')}</Tag>
        </li>
        {/if}
        {#each orderedAccess as entry (entry.grantId)}
          {@const identity = entry.displayName || entry.emailHint}
          <li>
            <Avatar name={identity} shape="circle" aria-hidden="true" />
            <div class="share-identity">
              <span>{identity}</span>
              {#if entry.displayName && entry.emailHint && entry.emailHint !== identity}
                <span class="share-detail">{entry.emailHint}</span>
              {/if}
            </div>
            {#if moderation}
              {#if entry.role === 'commenter'}
                <Button class="share-role" size="sm" variant="secondary" disabled={busy}
                  onclick={(event) => change({ grantId: entry.grantId, role: 'viewer' }, event.currentTarget)}>
                  {$translate('Passer en lecteur', 'Change to viewer')}
                </Button>
              {:else}
                <Tag class="share-role">{$translate('Lecteur', 'Viewer')}</Tag>
              {/if}
            {:else}
              <Select class="share-role" size="sm" aria-label={$translate(`Rôle de ${identity}`, `Role for ${identity}`)} value={entry.role}
                disabled={busy} onchange={(event) => updateRole(entry, event)}>
                {@render roles()}
              </Select>
            {/if}
            <Button size="sm" variant="secondary" data-remove={entry.grantId}
              aria-hidden={removal === entry.grantId ? true : undefined} disabled={busy || removal === entry.grantId}
              onclick={() => askToRemove(entry.grantId)}
              aria-label={$translate(`Retirer ${identity}`, `Remove ${identity}`)}>{$translate('Retirer', 'Remove')}</Button>
            {#if removal === entry.grantId}
              <div class="share-removal" role="group" aria-labelledby="share-remove-question">
                <p id="share-remove-question">{$translate(`Retirer l'accès de ${identity} ?`, `Remove access for ${identity}?`)}</p>
                <Button class="share-confirm" variant="danger" disabled={busy} onclick={() => removeAccess(entry.grantId, identity)}>
                  {$translate("Retirer l'accès", 'Remove access')}
                </Button>
                <Button class="share-keep" variant="secondary" disabled={busy} onclick={() => keepAccess(entry.grantId)}>
                  {$translate('Garder', 'Keep')}
                </Button>
              </div>
            {/if}
          </li>
        {/each}
      </ul>
      <p class="share-status field-hint" role="status">{status}</p>
      {#if refreshWarning}
        <p class="share-status field-hint">{refreshWarning.message}</p>
        <Button variant="secondary" disabled={busy} onclick={retryRefresh}>{$translate('Actualiser', 'Refresh')}</Button>
      {/if}
    </section>
  </div>
  {#snippet footer()}
    <div class="share-footer">
      {#if !moderation}
        <p class="field-hint">{$translate('Seules les personnes listées peuvent ouvrir ce lien.', 'Only the people listed can open this link.')}</p>
        <Button variant="secondary" onclick={copyLink}>{$translate('Copier le lien', 'Copy link')}</Button>
      {/if}
    </div>
  {/snippet}
</Modal>
