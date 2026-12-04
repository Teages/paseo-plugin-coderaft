import type { RpcInput } from '@getpaseo/plugin'
import type { greetingRpc } from '../shared/greeting'

export function createGreeting({ name }: RpcInput<typeof greetingRpc>) {
  return { message: `Hello, ${name}!` }
}
