<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { page } from '$app/stores';
  import { browser } from '$app/environment';
  import { beforeNavigate, goto } from '$app/navigation';
  import { get } from 'svelte/store';
  import '../app.css';
  import '../app.print.css';
  import Header from '$lib/components/Header.svelte';
  import Toast from '$lib/components/Toast.svelte';
  import NavigationGuard from '$lib/components/NavigationGuard.svelte';
  import ChatWidget from '$lib/components/ChatWidget.svelte';
  import { createSvelteKitContextProvider } from '@sentropic/cowork-bridge/core';
  import {
    createSvelteKitNavigation,
    initNavigation,
  } from '@sentropic/cowork-bridge/core';

  const contextProvider = createSvelteKitContextProvider(page, browser);
  import '$lib/i18n';
  import { _ } from 'svelte-i18n';
  import { initializeSession, session } from '$lib/stores/session';
  import { chatWidgetLayout } from '@sentropic/chat-ui/stores/chatWidgetLayout';
  import {
    organizationsStore,
    currentOrganizationId,
  } from '$lib/stores/organizations';
  import { foldersStore, currentFolderId } from '$lib/stores/folders';
  import { initiativesStore } from '$lib/stores/initiatives';
  import { queueStore } from '$lib/stores/queue';
  import { me } from '$lib/stores/me';
  import { streamHub } from '$lib/stores/streamHub';
  import {
    hiddenWorkspaceLock,
    noWorkspaceLock,
    workspaceScopeHydrated,
    loadUserWorkspaces,
    workspaceScope,
  } from '$lib/stores/workspaceScope';
  import { unsavedChangesStore } from '$lib/stores/unsavedChanges';
  import { addToast } from '$lib/stores/toast';
  import { themePreference } from '$lib/stores/themePreference';
  import { loadModelCatalog } from '$lib/stores/modelCatalog';

  // Keep header visible on /auth/devices (required for navigation).
  const AUTH_ROUTES = ['/auth/login', '/auth/register', '/auth/magic-link', '/auth/oauth', '/auth/federation'];

  // Public routes (accessible without authentication)
  const PUBLIC_ROUTES = [
    '/',
    '/auth/login',
    '/auth/register',
    '/auth/magic-link',
    '/auth/oauth',
    '/auth/federation',
  ];

  // Routes protégées (nécessitent une authentification)
  const PROTECTED_ROUTES = [
    '/home',
    '/organizations',
    '/folders',
    '/folder',
    '/initiative',
    '/workspaces',
    '/matrix',
    '/dashboard',
    '/dashboard-tmp',
    '/neutral',
    '/settings',
    '/auth/devices',
  ];

  $: hideHeader = AUTH_ROUTES.some((route) => {
    const path = $page.url.pathname;
    return path === route || path.startsWith(`${route}/`);
  });

  // Vérifier si une route est protégée
  function isProtectedRoute(path: string): boolean {
    // Dynamic routes with params (e.g. /organizations/[id], /organizations/new, /folders/[id], /usecase/[id])
    // These routes are all protected
    if (
      path.startsWith('/organizations/') ||
      path.startsWith('/folders/') ||
      path.startsWith('/folder/') ||
      path.startsWith('/initiative/') ||
      path.startsWith('/workspaces/')
    ) {
      return true;
    }
    // Vérifier les routes exactes protégées
    return PROTECTED_ROUTES.some(
      (route) => path === route || path.startsWith(`${route}/`),
    );
  }

  // Vérifier si une route est publique
  function isPublicRoute(path: string): boolean {
    // Page d'erreur (404) est toujours publique
    if ($page.status === 404 || $page.error) {
      return true;
    }
    // Vérifier les routes exactes publiques
    return PUBLIC_ROUTES.some(
      (route) => path === route || path.startsWith(`${route}/`),
    );
  }

  // Déterminer si on peut afficher le contenu (pour éviter le flash avant redirection)
  let canShowContent = false;
  $: {
    const path = $page.url.pathname;
    const publicRoute = isPublicRoute(path);
    const protectedRoute = isProtectedRoute(path);

    // On peut afficher si :
    // - Route publique : toujours afficher (pas besoin d'attendre la session)
    // - Route protégée : attendre que la session soit chargée ET que l'utilisateur soit authentifié
    // - Route non trouvée (404) : toujours afficher
    canShowContent =
      publicRoute || (!$session.loading && protectedRoute && !!$session.user);
  }

  // État du spinner avec délais pour éviter les blinks
  let showSpinner = false;
  let showSpinnerTimer: ReturnType<typeof setTimeout> | null = null;
  let hideSpinnerTimer: ReturnType<typeof setTimeout> | null = null;
  let chatDockPaddingLeft = '0px';
  let chatDockPaddingRight = '0px';
  let chatDockLeftWidth = '100%';
  let lockBodyScrollForDock = false;

  $: isLeftChatDrawer =
    $chatWidgetLayout.mode === 'docked' &&
    $chatWidgetLayout.isOpen &&
    $chatWidgetLayout.drawerSide === 'left' &&
    $chatWidgetLayout.dockWidthCss !== '100vw';

  $: chatDockPaddingLeft = isLeftChatDrawer
    ? $chatWidgetLayout.dockWidthCss
    : '0px';

  $: chatDockPaddingRight =
    $chatWidgetLayout.mode === 'docked' &&
    $chatWidgetLayout.isOpen &&
    !isLeftChatDrawer &&
    $chatWidgetLayout.dockWidthCss !== '100vw'
      ? $chatWidgetLayout.dockWidthCss
      : '0px';

  // Docked layout: keep the main page scrollbar on the LEFT pane (before the docked chat),
  // not at the far right of the viewport.
  $: lockBodyScrollForDock =
    $chatWidgetLayout.mode === 'docked' &&
    $chatWidgetLayout.isOpen &&
    $chatWidgetLayout.dockWidthCss !== '100vw';
  $: chatDockLeftWidth = lockBodyScrollForDock && !isLeftChatDrawer
    ? `calc(100vw - ${$chatWidgetLayout.dockWidthCss})`
    : '100%';

  // Gérer l'affichage du spinner avec délai de 0.5s
  $: {
    // Nettoyer les timers précédents
    if (showSpinnerTimer) {
      clearTimeout(showSpinnerTimer);
      showSpinnerTimer = null;
    }
    if (hideSpinnerTimer) {
      clearTimeout(hideSpinnerTimer);
      hideSpinnerTimer = null;
    }

    if (!canShowContent && !showSpinner) {
      // canShowContent est false, démarrer le timer pour afficher le spinner après 0.5s
      showSpinnerTimer = setTimeout(() => {
        if (!canShowContent) {
          showSpinner = true;
        }
        showSpinnerTimer = null;
      }, 500);
    } else if (!canShowContent && showSpinner) {
      // Le spinner est affiché et canShowContent redevient false, garder le spinner visible
      // (pas besoin de timer, on reste sur le spinner)
    } else if (canShowContent && showSpinner) {
      // Le spinner est affiché et canShowContent devient true, attendre 0.5s avant de le masquer
      hideSpinnerTimer = setTimeout(() => {
        if (canShowContent) {
          showSpinner = false;
        }
        hideSpinnerTimer = null;
      }, 500);
    } else if (canShowContent && !showSpinner) {
      // canShowContent est true et spinner pas affiché, ne rien faire (afficher directement le contenu)
      showSpinner = false;
    }
  }

  // Initialize session on app mount
  onMount(async () => {
    themePreference.init();
    initNavigation(createSvelteKitNavigation(goto));
    await initializeSession();
    loadModelCatalog();
  });

  // Clear all user-scoped stores when the authenticated user changes (incl. logout),
  // to prevent cross-account data "bleed" in the UI.
  const initialWorkspaceScope = $workspaceScope.selectedId ?? null;
  let sessionHydrated = !$session.loading;
  let lastUserId: string | null = null;
  let lastAdminScope: string | null = null;
  $: {
    const currentUserId = $session.user?.id ?? null;
    const currentScope = $workspaceScope.selectedId ?? null;
    const preserveInitialFolder =
      !sessionHydrated && currentScope === initialWorkspaceScope;

    if (currentUserId !== lastUserId || currentScope !== lastAdminScope) {
      // A scope change changes the tenant fence on the SSE URL. Reconnect so
      // events cannot remain bound to the previously selected workspace.
      streamHub.reset();
      organizationsStore.set([]);
      currentOrganizationId.set(null);
      foldersStore.set([]);
      if (!preserveInitialFolder) {
        currentFolderId.set(null);
      }
      initiativesStore.set([]);
      queueStore.set({ jobs: [], isLoading: false, lastUpdate: null });
      // `me` représente le profil de l'utilisateur courant (pas le scope admin).
      // On ne le vide que si l'utilisateur change.
      if (currentUserId !== lastUserId) {
        me.set({ loading: false, data: null, error: null });
      }
      lastUserId = currentUserId;
      lastAdminScope = currentScope;

      // Hydrate workspace roles early (prevents read-only banner flash on first navigation).
      if (currentUserId) {
        void loadUserWorkspaces();
      }
    }

    if (!$session.loading) {
      sessionHydrated = true;
    }
  }

  // Nettoyer les timers lors du démontage
  onDestroy(() => {
    if (showSpinnerTimer) {
      clearTimeout(showSpinnerTimer);
    }
    if (hideSpinnerTimer) {
      clearTimeout(hideSpinnerTimer);
    }
  });

  // Reactive check: redirect to login if accessing protected route without authentication
  $: if (!$session.loading) {
    const path = $page.url.pathname;
    const publicRoute = isPublicRoute(path);
    const protectedRoute = isProtectedRoute(path);

    // Rediriger vers login uniquement si :
    // - C'est une route protégée
    // - L'utilisateur n'est pas authentifié
    // - Ce n'est pas une page d'erreur (404)
    if (protectedRoute && !publicRoute && !$session.user) {
      goto(`/auth/login?returnUrl=${encodeURIComponent(path)}`);
    }
  }

  // No-workspace lock: if user has zero workspaces, restrict navigation to /settings.
  let lastNoWorkspaceRedirectPath: string | null = null;
  let noWorkspaceNavCancelInProgress = false;

  // Hidden workspace navigation lock (Option A):
  // - If a hidden workspace is selected (admin role), restrict navigation to /settings (+ public/auth routes).
  // - Redirect must be immediate (wins over autosave), but autosave can run best-effort in background.
  let lastHiddenLockRedirectPath: string | null = null;
  let hiddenNavCancelInProgress = false;

  onMount(() => {
    // Cancel client-side navigations early to prevent fetching forbidden views before redirect.
    beforeNavigate((nav) => {
      if (hiddenNavCancelInProgress) return;
      if (noWorkspaceNavCancelInProgress) return;
      if (!$session.user || $session.loading) return;
      if (!$workspaceScopeHydrated) return;
      const toPath = nav.to?.url?.pathname;
      if (!toPath) return;

      if ($noWorkspaceLock) {
        const isAllowed =
          toPath === '/settings' ||
          toPath.startsWith('/settings/') ||
          toPath.startsWith('/auth/') ||
          isPublicRoute(toPath);

        if (!isAllowed) {
          nav.cancel();
          noWorkspaceNavCancelInProgress = true;
          void goto('/settings').finally(() => {
            noWorkspaceNavCancelInProgress = false;
          });
        }
        return;
      }

      if (!$hiddenWorkspaceLock) return;

      const isAllowed =
        toPath === '/settings' ||
        toPath.startsWith('/settings/') ||
        toPath.startsWith('/auth/') ||
        isPublicRoute(toPath);

      if (!isAllowed) {
        nav.cancel();
        hiddenNavCancelInProgress = true;
        // Best-effort autosave (non-blocking)
        if (unsavedChangesStore.hasUnsavedChanges()) {
          void unsavedChangesStore.saveAll().then((ok) => {
            if (!ok) {
              addToast({
                type: 'warning',
                message: get(_)('workspace.hiddenAutosaveWarning'),
              });
            }
          });
        }
        void goto('/settings').finally(() => {
          hiddenNavCancelInProgress = false;
        });
      }
    });
  });
  $: if (
    !$session.loading &&
    $session.user &&
    $workspaceScopeHydrated &&
    $noWorkspaceLock
  ) {
    const path = $page.url.pathname;
    const isAllowed =
      path === '/settings' ||
      path.startsWith('/settings/') ||
      path.startsWith('/auth/') ||
      isPublicRoute(path);

    if (!isAllowed && path !== lastNoWorkspaceRedirectPath) {
      lastNoWorkspaceRedirectPath = path;
      goto('/settings');
    }
  } else {
    lastNoWorkspaceRedirectPath = null;
  }

  $: if (
    !$session.loading &&
    $session.user &&
    $workspaceScopeHydrated &&
    $hiddenWorkspaceLock
  ) {
    const path = $page.url.pathname;
    const isAllowed =
      path === '/settings' ||
      path.startsWith('/settings/') ||
      path.startsWith('/auth/') ||
      isPublicRoute(path);

    if (!isAllowed && path !== lastHiddenLockRedirectPath) {
      lastHiddenLockRedirectPath = path;

      goto('/settings');
    }
  } else {
    lastHiddenLockRedirectPath = null;
  }
</script>

<svelte:head>
  <title>Sentropic</title>
</svelte:head>

<div class="min-h-screen bg-slate-50 text-slate-900">
  <div
    class="box-border transition-[padding-left,padding-right,width] duration-200 h-[100dvh] overflow-y-auto slim-scroll"
    style:padding-left={chatDockPaddingLeft === '0px' ? undefined : chatDockPaddingLeft}
    style:padding-right={lockBodyScrollForDock ? '0px' : chatDockPaddingRight}
    style:width={lockBodyScrollForDock ? chatDockLeftWidth : '100%'}
  >
    {#if !hideHeader && canShowContent && !showSpinner}
      <Header />
    {/if}
    <main class="mx-auto max-w-7xl px-4 py-8">
      {#if showSpinner}
        <!-- Show a loader while we validate the session -->
        <div class="flex items-center justify-center min-h-[60vh]">
          <div class="text-center">
            <div
              class="inline-block animate-spin rounded-full h-12 w-12 border-b-2 border-indigo-600 mb-4"
            ></div>
            <p class="text-sm text-slate-600">{$_('common.sessionCheck')}</p>
          </div>
        </div>
      {:else if canShowContent}
        <slot />
      {/if}
    </main>
    <Toast />
    <NavigationGuard />
  </div>
  {#if $session.user}
    <ChatWidget {contextProvider} />
  {/if}
</div>
