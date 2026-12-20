<script lang="ts">
  import { onMount } from 'svelte';
  import AuthFederationVerifyEmail from '@sentropic/auth-ui/components/AuthFederationVerifyEmail.svelte';
  import { federationIdentityLabel } from '@sentropic/auth-ui';
  import { locale } from '$lib/locale';
  import { createIdpAuthTransport, resolveAuthUiLabels } from '$lib/auth-transport';
  import { fetchFederationProviders } from '$lib/oauth-transport';

  // The federation callback lands here when the provider shared no verified email. The challenge
  // cookie is bound to this origin, so the completion stays same-origin with `/api/v1/auth`.
  const transport = createIdpAuthTransport();
  let labels = $derived(resolveAuthUiLabels($locale));
  const providerId = new URLSearchParams(typeof window !== 'undefined' ? window.location.search : '').get('provider') ?? '';
  let providerLabel = $state(federationIdentityLabel({ id: providerId, provider: providerId }));

  onMount(async () => {
    const listed = (await fetchFederationProviders('')).find(({ id }) => id === providerId);
    if (listed) providerLabel = listed.label;
  });
</script>

<div class="flex items-center justify-center px-4 pb-16 pt-6">
  <AuthFederationVerifyEmail
    {transport}
    {labels}
    {providerLabel}
    onCompleted={(location) => window.location.assign(location)}
  />
</div>
