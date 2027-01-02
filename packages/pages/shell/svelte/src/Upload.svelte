<script lang="ts">
  import { onMount } from 'svelte';
  import { Alert, Button, Card, Input, Link, UnorderedList } from '@sentropic/design-system-svelte';
  import type { ArtifactScope, Asset, Workspace } from '../../../core/src/ports/pages.ts';
  import { bundleError } from '../../../core/src/ports/profile.ts';
  import { loginUrl, pages, type SiteAccount } from './api.ts';
  import { translate } from './locale.ts';
  import PersonalPages from './PersonalPages.svelte';

  let { accountReady }: { accountReady: Promise<SiteAccount | null> } = $props();
  let loaded = $state(false);
  let account = $state<SiteAccount | null>(null);
  let workspaces = $state<Workspace[]>([]);
  let workspaceRef = $state('');
  let title = $state('');
  let scope = $state<ArtifactScope>();
  let uploadUrl = $state('');
  let assets = $state<Asset[]>();
  let publishedUrl = $state('');
  let busy = $state(false);
  let error = $state('');
  let copied = $state(false);
  const validation = $derived(assets ? bundleError(assets, true) : '');

  async function run(action: () => Promise<void>) {
    busy = true;
    error = '';
    try {
      await action();
    } catch (cause) {
      error = cause instanceof Error ? cause.message : 'Pages request failed.';
    } finally {
      busy = false;
    }
  }

  onMount(() => {
    void run(async () => {
      try {
        account = await accountReady;
      } catch {
        error = 'Impossible de vérifier ta connexion.';
      } finally {
        loaded = true;
      }
      if (account?.approved && account.admin === undefined) {
        workspaces = (await pages.workspaces_list()).filter((workspace) => workspace.canPublish);
      }
    });
  });

  function prepare(event: SubmitEvent) {
    event.preventDefault();
    void run(async () => {
      const { artifactId } = await pages.artifacts_ensure({ workspaceRef, title: title.trim() });
      const nextScope = { artifactId, workspaceRef };
      const { url } = await pages.artifacts_create_upload_page(nextScope);
      const uploadPage = new URL(url, location.origin);
      if (uploadPage.origin !== location.origin) throw new Error('Upload page must open on the Pages site.');
      scope = nextScope;
      uploadUrl = uploadPage.href;
    });
  }

  function review() {
    if (!scope) return;
    const currentScope = scope;
    assets = undefined;
    void run(async () => { assets = await pages.artifacts_list_assets(currentScope); });
  }

  function publish() {
    if (!scope || !assets || validation) return;
    const input = { ...scope, assets };
    void run(async () => {
      try {
        const { url } = await pages.artifacts_publish_bundle_v2(input);
        const expected = `https://${input.artifactId}.${location.host}/`;
        if (url !== expected) throw new Error('Pages returned an invalid publication link.');
        publishedUrl = url;
      } catch (cause) {
        // Require a fresh list if the staged bundle changed in the upload tab.
        assets = undefined;
        throw cause;
      }
    });
  }

  async function copyLink() {
    copied = false;
    try {
      await navigator.clipboard.writeText(publishedUrl);
      copied = true;
    } catch {
      error = 'Select and copy the Pages link below.';
    }
  }
</script>

{#if account && account.admin !== undefined}
  <PersonalPages {account} />
{:else if !account}
  <main class="landing">
    <Card class="landing-card" aria-labelledby="landing-title">
      <h1 id="landing-title">Pages</h1>
      <p>{$translate('Publie des pages et des dossiers de décision, partage-les, et lis-les sur mobile.', 'Publish pages and decision dossiers, share them, and read them on mobile.')}</p>
      {#if error}<Alert tone="error" title={error} />{/if}
      {#if loaded}
        <Link class="signin-link" href={loginUrl()}>{$translate('Se connecter', 'Sign in')}</Link>
        <p class="field-hint">{$translate('Connexion avec ton compte Sentropic.', 'Sign in with your Sentropic account.')}</p>
      {/if}
    </Card>
  </main>
{:else}
<main class="legacy-upload" lang="en">
  <h1>Pages</h1>
  {#if error}<Alert tone="error" title={error} />{/if}
  {#if publishedUrl}
    <Card class="panel">
      <h2>Page published</h2>
      <Input label="Pages link" type="url" value={publishedUrl} readonly />
      <div class="page-actions">
        <Button variant="secondary" onclick={copyLink}>Copy Pages link</Button>
        <Link href={publishedUrl} aria-label={$translate('Ouvrir la page publiée', 'Open published page')}>{$translate('Ouvrir', 'Open')}</Link>
      </div>
      {#if copied}<Alert tone="success" title="Link copied." />{/if}
    </Card>
  {:else if scope}
    <Card class="panel">
      <h2>{$translate('Page d’envoi des fichiers', 'File upload page')}</h2>
      <div class="page-actions">
        <Link href={uploadUrl} target="_blank" rel="noopener" aria-label={$translate('Ouvrir la page d’envoi', 'Open upload page')}>
          {$translate('Ouvrir', 'Open')}
        </Link>
        <Button variant="secondary" onclick={review} disabled={busy}>Review files</Button>
      </div>
      {#if assets}
        <UnorderedList aria-label="Staged files" items={assets.map(({ path }) => path)} />
        {#if validation}<Alert title={validation} />{/if}
        <Button onclick={publish} disabled={busy || !!validation}>Publish page</Button>
      {/if}
    </Card>
  {:else if account?.approved && workspaces.length}
    <Card class="panel">
      <h2>{$translate('Préparer l’envoi des fichiers', 'Prepare the file upload')}</h2>
      <form class="field-stack" onsubmit={prepare}>
        <label>Workspace
          <select class="native-control" bind:value={workspaceRef} required>
            <option value="">Choose a workspace</option>
            {#each workspaces as workspace (workspace.ref)}
              <option value={workspace.ref}>{workspace.name}</option>
            {/each}
          </select>
        </label>
        <Input label="Title" bind:value={title} required />
        <Button type="submit" aria-label={$translate('Préparer l’envoi', 'Prepare upload')} disabled={busy || !workspaceRef || !title.trim()}>
          {$translate('Préparer', 'Prepare')}
        </Button>
      </form>
    </Card>
  {:else if loaded}
    <p>Publishing access is unavailable for this account.</p>
  {/if}
</main>
{/if}
