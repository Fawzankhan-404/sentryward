import { useApiKeyStatus, type ApiKey } from "./api"
import { connectionState, isCheckable, type ConnectionState } from "./health"
import { LLM_PROVIDERS } from "./providers"

// The row's tint, so the table highlights exactly what the header and the
// sidebar count as needing attention; an unverified check may be the host's
// hiccup, so it warns rather than alarms, like its badge.
export const ATTENTION: Partial<Record<ConnectionState, string>> = {
  blocked: "bg-destructive/5 hover:bg-destructive/10",
  unreadable: "bg-destructive/5 hover:bg-destructive/10",
  rejected: "bg-destructive/5 hover:bg-destructive/10",
  unverified: "bg-amber-500/5 hover:bg-amber-500/10",
}

// One provider's check, read per row so each shows when it last ran and can
// run it again. Shares its cache entry with the table's useApiKeyStatuses.
export function useProviderState(apiKey: ApiKey) {
  const checkable = isCheckable(apiKey)
  const { status, checkedAt, isFetching, refetch } = useApiKeyStatus(apiKey.provider, { enabled: checkable })
  // The last result stays up while a check reruns, as in the header and the
  // sidebar; only the recheck controls show the run.
  return {
    state: connectionState(apiKey, status),
    checkable,
    checkedAt,
    isFetching,
    recheck: () => void refetch(),
  }
}

export type ProviderState = ReturnType<typeof useProviderState>

// Written out under the badge rather than left in a tooltip, which touch
// screens never show.
export function reason(state: ConnectionState, key: ApiKey) {
  const { label } = LLM_PROVIDERS[key.provider]
  switch (state) {
    case "blocked":
      return "The privacy policy does not allow this provider or its host, so reviews cannot use it."
    case "unreadable":
      return "The server's encryption key changed, so the stored key can't be read. Enter it again."
    case "rejected":
      return "The provider rejected the stored key. Replace it to keep reviewing with it."
    case "unverified":
      return "The provider could not be reached to verify this connection."
    case "checking":
      return "Checking the connection with the provider."
    case "active":
      return `Reviews with ${label} models use this connection.`
    // Only stored keys are listed, so these never show.
    case "server":
    case "none":
      return "No key is stored for this provider."
  }
}
