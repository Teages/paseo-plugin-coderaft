import type { PluginButtonRegistration, PluginClientContext } from '@getpaseo/plugin/client'
import { LauncherPanel } from './client/launcher-panel'
import { messages } from './client/messages'
import { requestOpen } from './client/open-intent'
import { CoderaftSettings } from './client/settings'

export default function contribute(client: PluginClientContext) {
  client.addSettingsScreen({
    id: 'coderaft',
    title: messages.message('settings.title'),
    icon: 'CodeXml',
    Component: CoderaftSettings,
  })

  // Entry points only leave an open intent; the panel owns navigation.openBrowser,
  // so it is where coderaft actually opens as a tab on desktop.
  client.addWorkspacePanel({
    id: 'coderaft',
    title: 'coderaft',
    icon: 'CodeXml',
    locations: ['workspace', 'explorer'],
    Component: LauncherPanel,
  })

  // ⌘K: the workspace root.
  client.addCommandCenterItem({
    id: 'open-workspace-in-coderaft',
    title: messages.message('commandCenter.openWorkspaceInCoderaft'),
    icon: 'CodeXml',
    keywords: [
      'coderaft',
      'vscode',
      'editor',
      'code',
      'open',
      'workspace',
      'folder',
      'root',
    ],
    context: 'workspace',
    onSelect: ({ workspace, rpc, openPanel }) => {
      requestOpen(
        { kind: 'workspace', workspaceId: workspace.id },
        rpc,
        () => openPanel('coderaft', { location: 'workspace' }),
        'workspace',
      )
    },
  })

  client.addCommandCenterItem({
    id: 'manage-server',
    title: messages.message('commandCenter.manageServer'),
    icon: 'CodeXml',
    keywords: ['coderaft', 'vscode'],
    context: 'global',
    onSelect: ({ openSettings }) => openSettings('coderaft'),
  })

  // Header buttons are per workspace, so the daemon's workspace list decides
  // when one exists. The button only registers the intent: the panel resolves
  // the folder and owns the open-browser call.
  let stopped = false
  let releaseObservation: (() => void) | undefined
  const headerButtons = new Map<string, PluginButtonRegistration>()

  const registerHeaderButton = (workspaceId: string) => {
    if (stopped || headerButtons.has(workspaceId))
      return
    const registration = client.addHeaderButton({
      id: 'open-in-coderaft',
      workspaceId,
      button: {
        title: messages.message('commandCenter.openInCoderaft'),
        icon: 'CodeXml',
        label: messages.message('header.label'),
        behavior: {
          kind: 'action',
          onPress() {
            requestOpen(
              { kind: 'workspace', workspaceId },
              client.rpc,
              () => client.openPanel('coderaft', { workspaceId, location: 'workspace' }),
              'workspace',
            )
          },
        },
      },
    })
    headerButtons.set(workspaceId, registration)
  }

  const removeHeaderButton = (workspaceId: string) => {
    headerButtons.get(workspaceId)?.remove()
    headerButtons.delete(workspaceId)
  }

  // Reconciles against a full snapshot; updates only touch one workspace.
  const syncHeaderButtons = (workspaces: readonly { id: string }[]) => {
    const ids = new Set(workspaces.map(workspace => workspace.id))
    for (const id of [
      ...headerButtons.keys(),
    ]) {
      if (!ids.has(id))
        removeHeaderButton(id)
    }
    for (const id of ids) registerHeaderButton(id)
  }

  void client.paseo.workspaces
    .list({ subscribe: {} })
    .then(({ entries, subscription }) => {
      const release = () => {
        void subscription
          .release()
          .catch((error: unknown) => console.error(`[coderaft] workspace observation release failed: ${String(error)}`))
      }
      // The bootstrap can outlive the entry; drop it instead of registering late.
      if (stopped) {
        release()
        return undefined
      }
      releaseObservation = release
      syncHeaderButtons(entries)
      subscription.subscribe({
        snapshot: ({ entries }) => syncHeaderButtons(entries),
        update: (message) => {
          if (message.type !== 'workspace_update')
            return
          if (message.payload.kind === 'remove')
            removeHeaderButton(message.payload.id)
          else
            registerHeaderButton(message.payload.workspace.id)
        },
      })
      return undefined
    })
    .catch((error: unknown) => {
      if (!stopped) {
        console.error(`[coderaft] workspace observation failed: ${error instanceof Error
          ? error.message
          : String(error)}`)
      }
    })

  return () => {
    stopped = true
    releaseObservation?.()
    for (const registration of headerButtons.values()) registration.remove()
    headerButtons.clear()
  }
}
