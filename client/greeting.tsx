import type { PluginScreenProps, PluginSidebarItemProps } from '@getpaseo/plugin/client'
import { useRpc, useTranslation } from '@getpaseo/plugin/client'
import { SidebarRow } from '@getpaseo/plugin/client/ui'
import { useMutation } from '@tanstack/react-query'
import { useMemo } from 'react'
import { Pressable, Text, View } from 'react-native'
import { greetingRpc } from '../shared/greeting'
import { messages } from './messages'
import { openExternal } from './web'

export function GreetingScreen({ theme, layout }: PluginScreenProps) {
  const { t } = useTranslation(messages)
  const createGreeting = useRpc(greetingRpc)
  const greeting = useMutation({ mutationFn: createGreeting })
  const styles = useMemo(
    () => ({
      screen: {
        flex: 1,
        padding: layout.compact ? 16 : 24,
        backgroundColor: theme.colors.surface0,
      },
      text: { color: theme.colors.foreground },
      button: { padding: 12, backgroundColor: theme.colors.accent },
      buttonText: { color: theme.colors.accentForeground },
    }),
    [theme, layout.compact],
  )
  return (
    <View style={styles.screen}>
      <Text style={styles.text}>{greeting.data?.message ?? t('screen.ask')}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t('screen.createA11y')}
        style={styles.button}
        onPress={() => greeting.mutate({ name: 'Paseo' })}
      >
        <Text style={styles.buttonText}>{t('screen.create')}</Text>
      </Pressable>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={t('screen.openSiteA11y')}
        style={styles.button}
        onPress={() => openExternal('https://paseo.sh')}
      >
        <Text style={styles.buttonText}>{t('screen.openSite')}</Text>
      </Pressable>
    </View>
  )
}

export function GreetingItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="MessageCircle"
      active={currentScreen?.screenId === 'greeting'}
      onPress={() => openScreen({ screenId: 'greeting' })}
    />
  )
}
