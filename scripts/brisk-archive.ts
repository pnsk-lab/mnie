import { Database } from 'bun:sqlite'
import { loadConfig } from '../apps/mnie-server/src/config'
import type { StoredSbiPasskeySecret } from '../apps/mnie-server/src/providers/credentials'
import { readSecret } from '../apps/mnie-server/src/security/keyring'
import {
  importLegacyBriskArchive,
  recordBriskArchive,
  repackBriskArchive,
  replayBriskArchive,
  verifyBriskArchive,
} from '../packages/experimental-brisk-archive/src'
import { createPasskeySession } from '../packages/provider-sbi-sec/src/brisk'

async function record(profileId: string, path: string, liveOnly: boolean) {
  const config = loadConfig()
  const sqlite = new Database(config.databasePath, { readonly: true, strict: true })
  let keyringAccount: string
  try {
    const row = sqlite
      .query<{ keyring_account: string }, [string]>(
        "SELECT keyring_account FROM account_profiles WHERE provider = 'sbisec' AND id = ?",
      )
      .get(profileId)
    if (!row) throw new Error('SBI profile not found')
    keyringAccount = row.keyring_account
  } finally {
    sqlite.close()
  }
  const { sbiLoginOptions } = await import('../apps/mnie-server/src/providers/sbi')
  const secret = await readSecret<StoredSbiPasskeySecret>(keyringAccount)
  const abort = new AbortController()
  const stop = () => abort.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    const session = await createPasskeySession(sbiLoginOptions(secret, config))
    console.log(await recordBriskArchive(session, path, { signal: abort.signal, liveOnly }))
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

const [command, first, second, flag, ...extra] = process.argv.slice(2)
if (command === 'import' && first && second && !flag) {
  await importLegacyBriskArchive(first, second)
} else if (command === 'repack' && first && second && !flag) {
  await repackBriskArchive(first, second)
} else if (command === 'verify' && first && !flag) {
  console.log(await verifyBriskArchive(first, second))
} else if (
  command === 'record' &&
  first &&
  second &&
  (!flag || flag === '--live-only') &&
  !extra.length
) {
  await record(first, second, flag === '--live-only')
} else if (command === 'replay' && first && !flag) {
  let trades = 0
  const market = await replayBriskArchive(first, { onTrade: () => trades++ })
  console.log({
    tradingDate: market.metadata.date,
    issues: market.master.length,
    marketTimeUs: market.marketTimeUs,
    trades,
    sessionDone: market.sessionDone,
    reason: market.reason,
    hasIncompleteRecord: market.hasIncompleteRecord,
    ...(second && { quote: market.quote(second) }),
  })
} else {
  throw new Error(
    'Usage: brisk-archive.ts import <legacy-dir> <archive> | repack <source> <new-archive> | verify <archive> [legacy-dir] | record <profile-id> <archive> [--live-only] | replay <archive> [issue-code]',
  )
}
