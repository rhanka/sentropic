<script lang="ts">
  import { goto } from '$app/navigation';
  import OAuthConnections from '@sentropic/auth-ui/components/OAuthConnections.svelte';
  import type { OAuthConnectionsProps } from '@sentropic/auth-ui';
  import { ApiError, apiFetch } from '$lib/api';
  import { locale } from '$lib/locale';

  const path = '/api/v1/auth/oauth/connections';
  async function request(suffix = '', body?: string) {
    try {
      return await apiFetch(path + suffix, { method: 'POST', body });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        await goto('/auth/login?returnUrl=%2Fauth%2Fconnections');
      }
      throw error;
    }
  }
  const load: OAuthConnectionsProps['load'] = async () => (await request()).json();
  const cut: OAuthConnectionsProps['cut'] = async key => { await request('/cut', JSON.stringify(key)); };
</script>

<div class="mx-auto max-w-xl px-4 py-10">
  <OAuthConnections locale={$locale} {load} {cut} />
</div>
