import type { ServerConfig } from './config'
import type { Db } from './db'

export interface AppBindings {
  Bindings: { server?: Pick<Bun.Server<unknown>, 'timeout'> }
  Variables: {
    db: Db
    config: ServerConfig
    authenticated: boolean
    auth: AuthContext
  }
}

export type AuthContext =
  | {
      type: 'none'
      authenticated: false
    }
  | {
      type: 'session'
      authenticated: true
      sessionId: string
    }
  | {
      type: 'apiKey'
      authenticated: true
      apiKeyId: string
      scopes: string[]
    }
