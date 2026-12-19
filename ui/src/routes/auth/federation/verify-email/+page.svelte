<script lang="ts">
  import { onMount } from 'svelte';
  import { page } from '$app/stores';
  import { locale } from 'svelte-i18n';
  import AuthFederationVerifyEmail from '@sentropic/auth-ui/components/AuthFederationVerifyEmail.svelte';
  import { federationIdentityLabel } from '@sentropic/auth-ui';
  import { loadFederationProviders } from '@sentropic/cluster-mesh/ui/auth-flow';
  import { createSentropicAuthTransport, resolveAuthUiLabels } from '$lib/services/auth-transport';
  import { apiFetchResponse } from '$lib/utils/api';

  // The federation callback lands here when the provider shared no verified email (Facebook, or
  // GitHub without a verified primary email). The completion signs the user in with the session
  // cookie and returns the next location (the OAuth continuation or the app landing page).
  const transport = createSentropicAuthTransport();
  $: labels = resolveAuthUiLabels($locale);
  const providerId = $page.url.searchParams.get('provider') ?? '';
  let providerLabel = federationIdentityLabel({ id: providerId, provider: providerId });

  onMount(async () => {
    const providers = await loadFederationProviders(() => apiFetchResponse('/auth/federation/providers', { method: 'GET' }));
    providerLabel = providers.find(({ id }) => id === providerId)?.label ?? providerLabel;
  });
</script>

<div class="min-h-screen flex items-center justify-center bg-gray-50">
  <AuthFederationVerifyEmail
    {transport}
    {labels}
    {providerLabel}
    onCompleted={(location) => window.location.assign(location)}
  />
</div>
