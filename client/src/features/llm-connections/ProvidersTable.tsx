import { useMemo, useState } from "react"
import { SortableHead } from "@/components/SortableHead"
import { SortControl } from "@/components/SortControl"
import { Card, CardContent } from "@/components/ui/card"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useIsBelowSm } from "@/hooks/use-mobile"
import { nextSort, type Sort } from "@/hooks/use-sort"
import { cn } from "@/lib/utils"
import { useApiKeyStatuses, type ApiKey, type LlmConnectionStatus, type LlmProvider } from "./api"
import { ConnectionStateBadge } from "./ApiKeyStatusBadge"
import { connectionState, isCheckable, STATE_RANK, type ConnectionState } from "./health"
import { LLM_PROVIDERS } from "./providers"
import { ProviderButtons, ProviderCell, UpdatedText } from "./ProviderRow"
import { ATTENTION, reason, useProviderState } from "./providerState"

export type ProviderSortKey = "provider" | "status" | "updated"

const COLUMNS: { key: ProviderSortKey; label: string }[] = [
  { key: "provider", label: "Provider" },
  { key: "status", label: "Status" },
  { key: "updated", label: "Updated" },
]

type Statuses = Partial<Record<LlmProvider, LlmConnectionStatus | undefined>>

function sortValue(key: ApiKey, sortKey: ProviderSortKey, statuses: Statuses): string | number | null {
  switch (sortKey) {
    case "provider":
      return LLM_PROVIDERS[key.provider].label.toLowerCase()
    case "status":
      return STATE_RANK[connectionState(key, statuses[key.provider])]
    case "updated":
      return key.updatedAt ? new Date(key.updatedAt).getTime() : null
  }
}

// With no column sorted, `keys` keeps the saved order the API sends. A key
// with no update time sorts last either way.
function sortKeys(keys: ApiKey[], sort: Sort<ProviderSortKey>, statuses: Statuses) {
  if (!sort) return keys
  const sign = sort.dir === "asc" ? 1 : -1
  const label = (key: ApiKey) => LLM_PROVIDERS[key.provider].label
  return [...keys].sort((a, b) => {
    const left = sortValue(a, sort.key, statuses)
    const right = sortValue(b, sort.key, statuses)
    if (left !== right) {
      if (left === null) return 1
      if (right === null) return -1
      return (left < right ? -1 : 1) * sign
    }
    return label(a).localeCompare(label(b))
  })
}

interface RowHandlers {
  onDetails: (key: ApiKey) => void
  onConnect: (key: ApiKey) => void
  onRemove: (key: ApiKey) => void
}

function StatusCell({ apiKey, state }: { apiKey: ApiKey; state: ConnectionState }) {
  return (
    <div className="flex min-w-0 flex-col items-start gap-1">
      <ConnectionStateBadge state={state} />
      <p className="text-xs whitespace-normal text-muted-foreground">{reason(state, apiKey)}</p>
    </div>
  )
}

function ProviderTableRow({ apiKey, onDetails, onConnect, onRemove }: { apiKey: ApiKey } & RowHandlers) {
  const provider = useProviderState(apiKey)
  return (
    <TableRow
      aria-label={LLM_PROVIDERS[apiKey.provider].label}
      data-attention={ATTENTION[provider.state] ? provider.state : undefined}
      className={cn(ATTENTION[provider.state])}
    >
      <TableCell className="max-w-xs">
        <ProviderCell apiKey={apiKey} />
      </TableCell>
      <TableCell className="max-w-sm">
        <StatusCell apiKey={apiKey} state={provider.state} />
      </TableCell>
      <TableCell>
        <UpdatedText apiKey={apiKey} checkedAt={provider.checkedAt} />
      </TableCell>
      <TableCell>
        <div className="flex items-center justify-end gap-2">
          <ProviderButtons
            apiKey={apiKey}
            provider={provider}
            onDetails={() => onDetails(apiKey)}
            onConnect={() => onConnect(apiKey)}
            onRemove={() => onRemove(apiKey)}
          />
        </div>
      </TableCell>
    </TableRow>
  )
}

function ProviderItem({ apiKey, onDetails, onConnect, onRemove }: { apiKey: ApiKey } & RowHandlers) {
  const provider = useProviderState(apiKey)
  return (
    <li
      aria-label={LLM_PROVIDERS[apiKey.provider].label}
      data-attention={ATTENTION[provider.state] ? provider.state : undefined}
      className="flex flex-col gap-2 border-b py-3 last:border-0"
    >
      <ProviderCell apiKey={apiKey} />
      <StatusCell apiKey={apiKey} state={provider.state} />
      <UpdatedText apiKey={apiKey} checkedAt={provider.checkedAt} />
      <div className="flex flex-wrap items-center gap-2">
        <ProviderButtons
          apiKey={apiKey}
          provider={provider}
          onDetails={() => onDetails(apiKey)}
          onConnect={() => onConnect(apiKey)}
          onRemove={() => onRemove(apiKey)}
        />
      </div>
    </li>
  )
}

// The workspace's connected providers (stored keys) only; the rest are added
// from the Add connection sheet. There are only a few, so nothing filters them.
export function ProvidersTable({ keys, ...handlers }: { keys: ApiKey[] } & RowHandlers) {
  const cards = useIsBelowSm()
  const [sort, setSort] = useState<Sort<ProviderSortKey>>(null)
  // Same cache entries as each row's own check, so sorting by status starts
  // no extra calls to the providers.
  const checkable = useMemo(() => keys.filter(isCheckable), [keys])
  const statuses = useApiKeyStatuses(checkable)
  const sorted = useMemo(() => sortKeys(keys, sort, statuses), [keys, sort, statuses])

  // Below `sm` the columns become a stacked item per provider, so the list
  // reflows at 320px instead of scrolling sideways (WCAG 1.4.10).
  if (cards) {
    return (
      <Card>
        <CardContent>
          <SortControl columns={COLUMNS} defaultLabel="Saved order" sort={sort} onSortChange={setSort} />
          <ul aria-label="LLM providers">
            {sorted.map((key) => (
              <ProviderItem key={key.provider} apiKey={key} {...handlers} />
            ))}
          </ul>
        </CardContent>
      </Card>
    )
  }

  return (
    <Card>
      <CardContent>
        <Table aria-label="LLM providers">
          <TableHeader>
            <TableRow>
              {COLUMNS.map((column) => (
                <SortableHead
                  key={column.key}
                  label={column.label}
                  sortKey={column.key}
                  sort={sort}
                  onSort={(key) => setSort((current) => nextSort(current, key))}
                />
              ))}
              <TableHead>
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {sorted.map((key) => (
              <ProviderTableRow key={key.provider} apiKey={key} {...handlers} />
            ))}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  )
}
