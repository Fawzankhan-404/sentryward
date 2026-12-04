import { useMemo, useState } from "react"
import { Link } from "react-router"
import { FolderGit2, Info, MoreHorizontal, RefreshCw, Trash2 } from "lucide-react"
import { SortableHead } from "@/components/SortableHead"
import { SortControl } from "@/components/SortControl"
import { NoMatchesRow } from "@/components/TableFilters"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useIsBelowSm } from "@/hooks/use-mobile"
import { nextSort, type Sort } from "@/hooks/use-sort"
import { formatDate } from "@/lib/time"
import { cn } from "@/lib/utils"
import { STATUS_RANK, type Connection, type ConnectionStatus } from "./api"
import { ConnectionStatusBadge } from "./ConnectionStatusBadge"
import { kindLabel } from "./forgeKind"
import { PROVIDERS } from "./providers"

export type ConnectionSortKey = "account" | "status" | "repositories" | "added"

const COLUMNS: { key: ConnectionSortKey; label: string }[] = [
  { key: "account", label: "Account" },
  { key: "status", label: "Status" },
  { key: "repositories", label: "Repositories" },
  { key: "added", label: "Added" },
]

type Statuses = Record<string, ConnectionStatus | undefined>

function sortValue(connection: Connection, key: ConnectionSortKey, statuses: Statuses): string | number {
  switch (key) {
    case "account":
      return `${connection.accountLogin} ${connection.host}`.toLowerCase()
    case "status": {
      // Still being checked sorts after every known status.
      const status = statuses[connection.id]
      return status ? STATUS_RANK[status] : Object.keys(STATUS_RANK).length
    }
    case "repositories":
      return connection.repositoryCount
    case "added":
      return new Date(connection.createdAt).getTime()
  }
}

// With no column sorted, `connections` keeps the saved order the API sends.
function sortConnections(connections: Connection[], sort: Sort<ConnectionSortKey>, statuses: Statuses) {
  if (!sort) return connections
  const sign = sort.dir === "asc" ? 1 : -1
  return [...connections].sort((a, b) => {
    const left = sortValue(a, sort.key, statuses)
    const right = sortValue(b, sort.key, statuses)
    if (left !== right) return (left < right ? -1 : 1) * sign
    return a.accountLogin.localeCompare(b.accountLogin)
  })
}

const manageHref = (connection: Connection) => `/repositories?tab=repositories&account=${connection.id}`

function ConnectionActions({
  connection,
  canManage,
  onDetails,
  onRemove,
}: {
  connection: Connection
  canManage: boolean
  onDetails: () => void
  onRemove: () => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${connection.accountLogin}`}>
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      {/* The shared menu matches its trigger's width, which is far too narrow for an icon button. */}
      <DropdownMenuContent align="end" className="w-max whitespace-nowrap">
        <DropdownMenuItem onSelect={onDetails}>
          <Info />
          Details
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link to={manageHref(connection)}>
            <FolderGit2 />
            Manage repositories
          </Link>
        </DropdownMenuItem>
        {canManage && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onSelect={onRemove}>
              <Trash2 />
              Remove
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function AccountCell({ connection }: { connection: Connection }) {
  const provider = PROVIDERS[connection.provider]
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-background">
        <provider.icon className="size-4" aria-hidden />
      </span>
      <div className="min-w-0">
        <p className="truncate font-medium">{connection.accountLogin}</p>
        <p className="truncate text-xs text-muted-foreground">
          <span>{connection.host}</span> · <span>{kindLabel(connection)}</span>
        </p>
      </div>
    </div>
  )
}

function RepositoriesLink({ connection }: { connection: Connection }) {
  const count = connection.repositoryCount
  return (
    <Link to={manageHref(connection)} className="text-muted-foreground tabular-nums hover:text-foreground hover:underline">
      {count} {count === 1 ? "repository" : "repositories"}
    </Link>
  )
}

function AddedCell({ connection }: { connection: Connection }) {
  return (
    <span className="text-xs text-muted-foreground">
      Added by <span title={connection.createdBy?.email}>{connection.createdBy?.name ?? "Removed user"}</span>
      {" · "}
      <span title={new Date(connection.createdAt).toLocaleString()}>{formatDate(connection.createdAt)}</span>
    </span>
  )
}

// Connecting the same account again swaps in new credentials and keeps its
// repositories. Members cannot, so they see no button.
function ReconnectButton({ revoked, canManage, onReconnect }: { revoked: boolean; canManage: boolean; onReconnect: () => void }) {
  if (!revoked || !canManage) return null
  return (
    <Button size="sm" onClick={onReconnect}>
      <RefreshCw />
      Reconnect
    </Button>
  )
}

export function ConnectionsTable({
  connections,
  statuses,
  canManage,
  onDetails,
  onRemove,
  onReconnect,
}: {
  // Filtered, in the saved order.
  connections: Connection[]
  statuses: Statuses
  // Members can look but not remove or reconnect (the server refuses them).
  canManage: boolean
  onDetails: (connection: Connection) => void
  onRemove: (connection: Connection) => void
  onReconnect: (connection: Connection) => void
}) {
  const cards = useIsBelowSm()
  const [sort, setSort] = useState<Sort<ConnectionSortKey>>(null)
  const sorted = useMemo(() => sortConnections(connections, sort, statuses), [connections, sort, statuses])

  // Below `sm` the columns become a stacked card per connection, so the list
  // reflows at 320px instead of scrolling sideways (WCAG 1.4.10).
  if (cards) {
    return (
      <Card>
        <CardContent>
          <SortControl columns={COLUMNS} defaultLabel="Saved order" sort={sort} onSortChange={setSort} />
          {sorted.length ? (
            <ul aria-label="Connections">
              {sorted.map((connection) => {
                const status = statuses[connection.id]
                return (
                  <li
                    key={connection.id}
                    aria-label={connection.accountLogin}
                    className="flex flex-col gap-2 border-b py-3 last:border-0"
                  >
                    <div className="flex items-start gap-2">
                      <div className="min-w-0 flex-1">
                        <AccountCell connection={connection} />
                      </div>
                      <ConnectionActions
                        connection={connection}
                        canManage={canManage}
                        onDetails={() => onDetails(connection)}
                        onRemove={() => onRemove(connection)}
                      />
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <ConnectionStatusBadge status={status} />
                      <RepositoriesLink connection={connection} />
                    </div>
                    <AddedCell connection={connection} />
                    <ReconnectButton
                      revoked={status === "revoked"}
                      canManage={canManage}
                      onReconnect={() => onReconnect(connection)}
                    />
                  </li>
                )
              })}
            </ul>
          ) : (
            <p className="py-8 text-center text-muted-foreground">No connections match your filters.</p>
          )}
        </CardContent>
      </Card>
    )
  }

  return (
    <Card>
      <CardContent>
        <Table aria-label="Connections">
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
              <TableHead className="w-10" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {!sorted.length && (
              <NoMatchesRow colSpan={COLUMNS.length + 1}>No connections match your filters.</NoMatchesRow>
            )}
            {sorted.map((connection) => {
              const status = statuses[connection.id]
              const revoked = status === "revoked"
              return (
                <TableRow
                  key={connection.id}
                  aria-label={connection.accountLogin}
                  className={cn(revoked && "bg-destructive/5 hover:bg-destructive/10")}
                >
                  <TableCell className="max-w-sm">
                    <AccountCell connection={connection} />
                  </TableCell>
                  <TableCell>
                    <ConnectionStatusBadge status={status} />
                  </TableCell>
                  <TableCell>
                    <RepositoriesLink connection={connection} />
                  </TableCell>
                  <TableCell>
                    <AddedCell connection={connection} />
                  </TableCell>
                  <TableCell>
                    <div className="flex items-center justify-end gap-2">
                      <ReconnectButton revoked={revoked} canManage={canManage} onReconnect={() => onReconnect(connection)} />
                      <ConnectionActions
                        connection={connection}
                        canManage={canManage}
                        onDetails={() => onDetails(connection)}
                        onRemove={() => onRemove(connection)}
                      />
                    </div>
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </CardContent>
    </Card>
  )
}
