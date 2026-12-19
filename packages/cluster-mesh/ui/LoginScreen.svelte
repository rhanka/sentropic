<script lang="ts">
  import { onMount } from 'svelte';
  import AuthLogin from '@sentropic/auth-ui/components/AuthLogin.svelte';
  import type { AuthUiFederationProvider } from '@sentropic/auth-ui';
  import { completeIdentityAuth, type IdentityAuthScreenPorts } from './auth-flow.js';
  export let ports: IdentityAuthScreenPorts;
  let federationProviders: AuthUiFederationProvider[] = [];
  onMount(() => { void ports.loadFederationProviders?.().then(providers => { federationProviders = providers; }); });
</script>

<AuthLogin transport={ports.transport} labels={ports.labels} presetEmail={ports.presentation.email}
  registerHref={ports.registerHref} {federationProviders} onLoggedIn={session => completeIdentityAuth(ports, session)}>
  <a slot="register-new-device" href={ports.registerHref} class="text-primary focus-visible:ring-2 focus-visible:ring-primary/30">
    {ports.labels.loginRegisterNewDevice}
  </a>
</AuthLogin>
