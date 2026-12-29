<script lang="ts">
  import { locale } from '$lib/locale';
  import type { OAuthResumeNotice } from '$lib/oauth-transport';

  let { notice, registered }: { notice?: OAuthResumeNotice | null; registered?: boolean } = $props();

  const sentences = {
    fr: {
      registered: 'Votre compte est créé.',
      expired: 'Ce lien de connexion a expiré. Rouvrez la page que vous vouliez voir.',
      unavailable: 'Connexion impossible pour le moment. Réessayez dans quelques minutes.',
    },
    en: {
      registered: 'Your account is created.',
      expired: 'This sign-in link has expired. Open the page you wanted to see again.',
      unavailable: 'Sign-in is not available for now. Try again in a few minutes.',
    },
  };
  let words = $derived(sentences[$locale]);
</script>

<div class="mx-auto grid w-full max-w-md gap-2 px-4 py-8 text-center text-base text-[var(--st-semantic-text-primary)]" role="status">
  {#if registered}<p>{words.registered}</p>{/if}
  {#if notice}<p>{words[notice]}</p>{/if}
</div>
