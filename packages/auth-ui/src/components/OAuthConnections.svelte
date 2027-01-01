<script lang="ts">
  import { onMount } from 'svelte';
  import { Alert, Button, Typography } from '@sentropic/design-system-svelte';
  import { createDefaultOAuthConsentLabels, createFrenchOAuthConsentLabels } from '../labels.js';
  import { connectionsTitle, describeOAuthScope, type OAuthConnection, type OAuthConnectionsProps } from '../oauth-consent.js';

  let { locale, load, cut }: OAuthConnectionsProps = $props();
  const fr = $derived(locale.startsWith('fr'));
  const labels = $derived(fr ? createFrenchOAuthConsentLabels() : createDefaultOAuthConsentLabels());
  let rows = $state<OAuthConnection[] | null>(null);
  let ttl = $state(3600);
  let selected = $state<OAuthConnection | null>(null);
  let busy = $state(false);
  let error = $state(false);
  let disconnected = $state(false);

  const deadline = $derived(ttl === 3600
    ? (fr ? "L'accès s'arrête dans l'heure." : 'Access ends within an hour.')
    : (fr ? "L'accès s'arrête dans un délai de " : 'Access ends within ') + new Intl.NumberFormat(locale, {
      style: 'unit', unit: ttl % 60 === 0 ? 'minute' : 'second', unitDisplay: 'long',
    }).format(ttl % 60 === 0 ? ttl / 60 : ttl) + '.');

  onMount(() => {
    void load().then(result => {
      rows = result.connections;
      ttl = result.accessTokenTtlSeconds;
    }).catch(() => { error = true; });
  });

  async function disconnect(connection: OAuthConnection) {
    if (busy) return;
    busy = true;
    error = false;
    disconnected = false;
    const { client, resource } = connection;
    try {
      await cut({ client, resource });
      rows = rows?.filter(row => row.client !== client || row.resource !== resource) ?? null;
      selected = null;
      disconnected = true;
    } catch {
      error = true;
    } finally {
      busy = false;
    }
  }
</script>

<section aria-label={connectionsTitle(locale)}>
  <Typography variant="h2">{connectionsTitle(locale)}</Typography>
  {#if error}<Alert tone="error" title={labels.errorGeneric} />{/if}
  {#if disconnected}<p role="status">{deadline}</p>{/if}
  {#if rows?.length === 0}<p>{fr ? 'Aucun assistant connecté.' : 'No connected assistants.'}</p>{/if}
  {#if !rows && !error}<p role="status">{labels.loading}</p>{/if}
  {#each rows ?? [] as connection}
    <article class="connection">
      <Typography variant="h3"><bdi>{connection.name}</bdi></Typography>
      <p>{connection.product ?? (fr ? 'Compte Sentropic' : 'Sentropic account')}</p>
      {#each connection.returnUris as uri}<p dir="ltr">{uri}</p>{/each}
      <p>{fr ? 'Accord du' : 'Agreed on'} <time datetime={connection.agreedAt}>
        {new Intl.DateTimeFormat(locale, { dateStyle: 'long' }).format(new Date(connection.agreedAt))}
      </time></p>
      <ul>
        {#each connection.scopes as scope}<li>{describeOAuthScope(labels, scope)}</li>{/each}
      </ul>
      {#if selected === connection}
        <p>{fr ? 'Couper cette connexion ?' : 'Disconnect this assistant?'} {deadline}</p>
        <Button disabled={busy} onclick={() => void disconnect(connection)}>{fr ? 'Confirmer' : 'Confirm'}</Button>
        <Button disabled={busy} onclick={() => { selected = null; }}>{fr ? 'Annuler' : 'Cancel'}</Button>
      {:else}
        <Button disabled={busy} onclick={() => { selected = connection; }}>{fr ? 'Couper' : 'Disconnect'}</Button>
      {/if}
    </article>
  {/each}
</section>

<style>
  .connection { min-width: 0; overflow-wrap: anywhere; border-block-end: 1px solid #dde2ea; padding-block: 1rem; }
</style>
