{#snippet renderChatBodyHost()}
            <div class="flex-1 min-h-0 overflow-hidden">
              {#if !extensionChatGateState.blockChatPanel}
                <ChatPanel
                  bind:this={chatPanelRef}
                  bind:sessions={chatSessions}
                  bind:sessionId={chatSessionId}
                  bind:draft={chatDraft}
                  bind:loadingSessions={chatLoadingSessions}
                  {contextStore}
                />
              {/if}
            </div>
            {/snippet}

{#snippet renderContentGateHost(renderReady: import('svelte').Snippet<[]>)}
        {#if extensionChatGateState.showLoadingState}
          <div class="h-full min-h-0 flex items-center justify-center px-4 py-6">
            <div
              class="w-full max-w-md rounded border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700 space-y-3"
            >
              <div>{$_('common.loading')}</div>
              <div class="text-xs text-slate-500">
                {extensionAuthStatus}
              </div>
            </div>
          </div>
        {:else if extensionChatGateState.showAuthState}
          <div class="h-full min-h-0 flex items-center justify-center px-4 py-6">
            <div
              class="w-full max-w-md rounded border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700 space-y-3"
            >
              <div>{$_('chat.extension.authRequired.title')}</div>
              <div class="text-xs text-slate-500">
                {$_('chat.extension.authRequired.description')}
              </div>
              <button
                class="rounded bg-primary px-3 py-1.5 text-xs font-semibold text-white hover:bg-primary/90"
                type="button"
                on:mousedown|stopPropagation={openExtensionSettingsMenu}
                on:click|stopPropagation={openExtensionSettingsMenu}
              >
                {$_('chat.extension.authRequired.openSettings')}
              </button>
            </div>
          </div>
        {:else if extensionWorkspaceOnboardingRequired}
          <div class="h-full min-h-0 flex items-center justify-center px-4 py-6">
            <div
              class="w-full max-w-md rounded border border-slate-200 bg-slate-50 p-4 text-sm text-slate-700 space-y-3"
            >
              <div>{$_('chat.extension.workspaceFlow.onboardingTitle')}</div>
              <div class="text-xs text-slate-500">
                {$_('chat.extension.workspaceFlow.onboardingDescription')}
              </div>
              <div class="space-y-2">
                <button
                  class="w-full rounded bg-primary px-3 py-1.5 text-xs font-semibold text-white hover:bg-primary/90 disabled:opacity-50"
                  type="button"
                  on:click={() => void createExtensionCodeWorkspace()}
                  disabled={extensionWorkspaceOnboardingBusy}
                >
                  {$_('chat.extension.workspaceFlow.createWorkspace')}
                </button>
                {#if extensionConfigForm.codeWorkspaces.length > 0}
                  <button
                    class="w-full rounded border border-slate-300 px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    type="button"
                    on:click={() => {
                      extensionSettingsTab = 'workspace';
                      showExtensionConfigMenu = true;
                    }}
                    disabled={extensionWorkspaceOnboardingBusy}
                  >
                    {$_('chat.extension.workspaceFlow.useExisting')}
                  </button>
                  <button
                    class="w-full rounded border border-slate-300 px-3 py-1.5 text-xs text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    type="button"
                    on:click={() => void deferExtensionWorkspaceMapping()}
                    disabled={extensionWorkspaceOnboardingBusy}
                  >
                    {$_('chat.extension.workspaceFlow.notNow')}
                  </button>
                {/if}
              </div>
              {#if extensionWorkspaceOnboardingError}
                <div class="rounded border border-red-200 bg-red-50 px-2 py-1 text-[11px] text-red-700 dark:border-red-800 dark:bg-red-950/60 dark:text-red-200">
                  {extensionWorkspaceOnboardingError}
                </div>
              {/if}
            </div>
          </div>
        {:else}
          {@render renderReady()}
        {/if}
{/snippet}

{#snippet renderAppDockContent(_dockParams: { isDocked: boolean; isMobileViewport: boolean })}
  <PackageChatWidget
    activeTab={activeTab}
    activeJobsCount={activeJobsCount}
    failedJobsCount={failedJobsCount}
    queueTabLabel={$_('chat.tabs.jobs')}
    onPurgeJobs={handlePurgeMyJobs}
    chatTabLabel={$_('chat.tabs.chat')}
    commentsTabLabel={$_('chat.tabs.comments')}
    widgetLabel={$_('chat.widget.bubbleLabel')}
    tabBarVariant="extension"
    showJobsBadge={false}
    showCommentsTab={!isPluginMode}
    onActiveTabChange={(tab: ChatWidgetTab) => (activeTab = tab)}
    headerGrip={{ enabled: placementMenuOwnsPlacement, dragging: headerGripDragging, onPointerDown: onHeaderPointerDown }}
    renderHeaderLeading={renderHeaderLeadingHost}
    renderHeaderActions={renderHeaderActionsHost}
    renderContentGate={renderContentGateHost}
    renderJobsPanel={renderJobsPanelHost}
    renderCommentsPanel={renderCommentsPanelHost}
    renderChatPanel={renderChatBodyHost}
    renderAgentsListHeader={renderAgentsListHeaderHost}
    renderConversationHeader={renderConversationHeaderHost}
    {agentsView}
    {canAgentsListBeDefaultView}
    agentsList={{
      rows: agentsRows,
      activeId: chatSessionId ?? undefined,
      onSelect: handleSelectAgentsEntry,
      onAction: handleAgentsAction,
      labels: (key: string) => $_(key),
      formatRelative: formatAgentsRelative,
    }}
    {agentsViewAnnouncement}
  />
{/snippet}

