import { safeStorage } from 'electron'

const NO_KEYRING = 'No system keyring was found (GNOME Keyring or KWallet), so keys cannot be stored safely.'

/** Null when secrets can be stored safely, otherwise why they cannot. */
export async function vaultProblem(): Promise<string | null> {
  if (process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text') return NO_KEYRING
  return (await safeStorage.isAsyncEncryptionAvailable()) ? null : NO_KEYRING
}

export async function encryptSecret(value: string): Promise<Uint8Array> {
  const problem = await vaultProblem()
  if (problem) throw new Error(problem)
  return safeStorage.encryptStringAsync(value)
}

export async function decryptSecret(encrypted: Uint8Array): Promise<string> {
  try {
    const { result } = await safeStorage.decryptStringAsync(Buffer.from(encrypted))
    return result
  } catch {
    throw new Error('A saved key or secret cannot be read with this computer’s keyring. If it comes from another computer, enter it again.')
  }
}
