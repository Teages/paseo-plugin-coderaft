import type { PluginClientContext } from '@getpaseo/plugin/client'
import { GreetingItem, GreetingScreen } from './client/greeting'
import { messages } from './client/messages'

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: 'greeting',
    title: messages.message('screen.title'),
    Component: GreetingScreen,
  })
  client.addSidebarHeaderItem({
    id: 'greeting',
    title: messages.message('screen.title'),
    Component: GreetingItem,
  })
  return () => {}
}
