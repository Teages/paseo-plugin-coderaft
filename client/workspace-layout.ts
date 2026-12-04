import * as pluginClient from '@getpaseo/plugin/client'

/**
 * The part of Paseo's 0.19 workspace layout API this plugin uses. It compiles
 * against SDK 0.18.1, whose types predate it, and the plugin still supports
 * hosts from 0.18.1 on, so everything here is optional at runtime.
 */
/** Where a launcher tab lives: a main pane, or the Explorer side pane. */
export type LauncherLocation = 'workspace' | 'explorer'

/** The slice of the host's layout state this plugin reads. */

export interface LauncherTabLayoutState {
  readonly panes: readonly { readonly id: string, readonly kind: 'main' | 'explorer' }[]
  readonly tabs: readonly { readonly id: string, readonly paneId: string | null }[]
}

export interface LauncherTabLayout {
  /** Asks first when the tab reports unsaved work; a no-op for an unknown tab id. */
  close: (tabId: string) => void
  /** The layout as it stands; the same object until something changes. */
  get: () => LauncherTabLayoutState
}

type LayoutHook = (workspaceId: string) => LauncherTabLayout

const runtime = pluginClient as unknown as { useWorkspaceLayout?: LayoutHook }

/**
 * The layout handle for `workspaceId`, or null on a host without the layout
 * API. The host's SDK decides whether the hook exists, so the branch is fixed
 * for the lifetime of the client bundle and the hook order stays stable.
 */
// eslint-disable-next-line react/no-unnecessary-use-prefix -- the host hook is reached through a runtime lookup
export function useLauncherLayout(workspaceId: string): LauncherTabLayout | null {
  const layoutOf = runtime.useWorkspaceLayout
  return layoutOf
    ? layoutOf(workspaceId)
    : null
}

/**
 * The id of the tab this panel renders in, when the host reports it. SDK 0.19
 * added `id` to `PluginTab`; older hosts omit it and the panel keeps its tab.
 */
export function launcherTabId(tab: unknown): string | null {
  const id = (tab as { id?: unknown } | null | undefined)?.id
  return typeof id === 'string' && id.length > 0
    ? id
    : null
}

/**
 * Which launcher a tab is: the Explorer pane's, or a main pane's (a phone's
 * workspace tab has no pane and counts as the workspace launcher). Null when the
 * host cannot say, which makes every claim eligible.
 */
export function launcherLocation(
  layout: LauncherTabLayout | null,
  tabId: string | null,
): LauncherLocation | null {
  if (!layout || !tabId)
    return null
  const state = layout.get()
  const tab = state.tabs.find(candidate => candidate.id === tabId)
  if (!tab)
    return null
  if (tab.paneId === null)
    return 'workspace'
  const pane = state.panes.find(candidate => candidate.id === tab.paneId)
  if (!pane)
    return null
  return pane.kind === 'explorer'
    ? 'explorer'
    : 'workspace'
}
