import { useEffect, useMemo, useRef, useState } from "react"
import { Link, useSearchParams } from "react-router"
import { CircleAlert, FolderGit2, Plus, RefreshCw } from "lucide-react"
import {
  ActiveFilterChips,
  FilterPopover,
  FilterSelect,
  FilterToolbar,
  SearchInput,
  type ActiveFilter,
} from "@/components/TableFilters"
import { usePagination } from "@/hooks/use-pagination"
import { ALL, matchesQuery, selectedLabel } from "@/lib/filters"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import { Skeleton } from "@/components/ui/skeleton"
import { useAuth } from "@/features/auth/useAuth"
import { AddReposSheet } from "@/features/forge/AddReposSheet"
import { FORGE_KIND_OPTIONS, forgeKey } from "@/features/forge/forgeKind"
import { RepoTable } from "@/features/forge/RepoTable"
import {
  byPosition,
  pausedConnections,
  STATUS_OPTIONS,
  useConnectionStatuses,
  useConnections,
  useRepos,
  type Connection,
  type ForgeRepo,
} from "@/features/forge/api"

const REVIEW_OPTIONS = [
  { value: "enabled", label: "Enabled" },
  { value: "disabled", label: "Disabled" },
]

type ConnectionsById = Record<string, Connection | undefined>

// The repo only knows its provider; the connection says how it was connected.
function repoForgeKey(repo: ForgeRepo, connections: ConnectionsById) {
  const connection = connections[repo.connectionId]
  return connection ? forgeKey(connection) : null
}

// Ignores ids that no longer match a connection, e.g. a stale link.
function initialAccount(requested: string | null, connections: Connection[]) {
  if (!requested) return ALL
  return connections.some((connection) => connection.id === requested) ? requested : ALL
}

// The search and filters sit above the grid, so their state lives here and
// the grid only shows what it is given.
function RepoList({
  repos,
  connections,
  canManage,
  onAdd,
}: {
  repos: ForgeRepo[]
  connections: Connection[]
  canManage: boolean
  onAdd: () => void
}) {
  const statuses = useConnectionStatuses(connections)
  const [params, setParams] = useSearchParams()
  const [query, setQuery] = useState("")
  const [forge, setForge] = useState(ALL)
  const [account, setAccount] = useState(() => initialAccount(params.get("account"), connections))
  const [status, setStatus] = useState(ALL)
  const [reviews, setReviews] = useState(ALL)

  // ?account= is a one-shot preset from the Connections tab's "Manage
  // repositories"; drop it so a reload does not override later filter changes.
  useEffect(() => {
    if (!params.has("account")) return
    setParams(
      (current) => {
        const next = new URLSearchParams(current)
        next.delete("account")
        return next
      },
      { replace: true },
    )
  }, [params, setParams])
  const filtering = forge !== ALL || account !== ALL || status !== ALL || reviews !== ALL

  function clearFilters() {
    setForge(ALL)
    setAccount(ALL)
    setStatus(ALL)
    setReviews(ALL)
  }

  const connectionsById = useMemo<ConnectionsById>(
    () => Object.fromEntries(connections.map((connection) => [connection.id, connection])),
    [connections],
  )

  const accountOptions = useMemo(
    () =>
      connections
        .map((connection) => ({ value: connection.id, label: `${connection.accountLogin} (${connection.host})` }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [connections],
  )

  const ordered = useMemo(() => [...repos].sort(byPosition), [repos])

  const filtered = useMemo(
    () =>
      ordered.filter(
        (repo) =>
          matchesQuery(query, repo.fullPath, repo.account.login, repo.account.host, repo.defaultBranch) &&
          (forge === ALL || repoForgeKey(repo, connectionsById) === forge) &&
          (account === ALL || repo.connectionId === account) &&
          // Connections still being checked match no specific status.
          (status === ALL || statuses[repo.connectionId] === status) &&
          (reviews === ALL || repo.enabled === (reviews === "enabled")),
      ),
    [ordered, query, forge, account, status, reviews, statuses, connectionsById],
  )

  // A new search or filter starts again from the first page. Not on mount, so
  // a linked ?repoPage= survives a reload.
  const pagination = usePagination("repo")
  const filterKey = JSON.stringify([query, forge, account, status, reviews])
  const lastFilterKey = useRef(filterKey)
  useEffect(() => {
    if (lastFilterKey.current === filterKey) return
    lastFilterKey.current = filterKey
    pagination.setPage(1)
  }, [filterKey, pagination])

  const activeFilters = [
    { label: "Forge", value: selectedLabel(forge, FORGE_KIND_OPTIONS), onRemove: () => setForge(ALL) },
    { label: "Account", value: selectedLabel(account, accountOptions), onRemove: () => setAccount(ALL) },
    { label: "Connection status", value: selectedLabel(status, STATUS_OPTIONS), onRemove: () => setStatus(ALL) },
    { label: "Reviews", value: selectedLabel(reviews, REVIEW_OPTIONS), onRemove: () => setReviews(ALL) },
  ].filter((filter): filter is ActiveFilter => filter.value !== null)

  return (
    <>
      <FilterToolbar align="start">
        <SearchInput label="Search repositories" value={query} onChange={setQuery} />
        <FilterPopover active={filtering} onClear={clearFilters} align="start">
          <FilterSelect
            id="repo-forge"
            label="Forge"
            allLabel="All forges"
            value={forge}
            onValueChange={setForge}
            options={FORGE_KIND_OPTIONS}
          />
          {/* With one connection the filter changes nothing, unless it was preset by "Manage repositories". */}
          {(accountOptions.length > 1 || account !== ALL) && (
            <FilterSelect
              id="repo-account"
              label="Account"
              allLabel="All accounts"
              value={account}
              onValueChange={setAccount}
              options={accountOptions}
            />
          )}
          <FilterSelect
            id="repo-status"
            label="Connection status"
            allLabel="All statuses"
            value={status}
            onValueChange={setStatus}
            options={STATUS_OPTIONS}
          />
          <FilterSelect
            id="repo-reviews"
            label="Reviews"
            allLabel="All reviews"
            value={reviews}
            onValueChange={setReviews}
            options={REVIEW_OPTIONS}
          />
        </FilterPopover>
        {canManage && (
          <Button size="sm" onClick={onAdd}>
            <Plus />
            Add repository
          </Button>
        )}
        {/* Last, so applying a filter does not shift the controls. */}
        <ActiveFilterChips filters={activeFilters} />
      </FilterToolbar>
      <PausedAlert connections={pausedConnections(connections, statuses)} />
      {/* Selected rows a filter hides stay selected but are not acted on. */}
      <RepoTable repos={filtered} statuses={statuses} canManage={canManage} />
    </>
  )
}

// Reconnecting the same account replaces the credentials on its connection,
// so unlike removing it, nothing is lost.
function PausedAlert({ connections }: { connections: Connection[] }) {
  if (!connections.length) return null
  return (
    <Alert variant="destructive">
      <CircleAlert />
      <AlertTitle>Automatic reviews are paused</AlertTitle>
      <AlertDescription>
        <p>
          The forge rejected the stored credentials for{" "}
          {connections.map((connection, index) => (
            <span key={connection.id}>
              {index > 0 && ", "}
              <span className="font-medium">
                {connection.accountLogin} ({connection.host})
              </span>
            </span>
          ))}
          . Connect the same account again to resume; its repositories and review history are kept.
        </p>
      </AlertDescription>
    </Alert>
  )
}

export function RepositoriesTab() {
  const { data, isPending } = useConnections()
  const { workspace } = useAuth()
  const canManage = workspace?.role === "owner" || workspace?.role === "admin"
  const repos = useRepos()
  const [adding, setAdding] = useState(false)
  const connections = data?.connections ?? []

  const sheet = <AddReposSheet connections={connections} open={adding} onOpenChange={setAdding} />

  if (isPending || (connections.length && repos.isPending)) {
    return (
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3" aria-busy="true">
        {[0, 1, 2].map((index) => (
          <Skeleton key={index} className="h-48 rounded-xl" />
        ))}
      </div>
    )
  }

  if (!connections.length) {
    return (
      <div className="flex flex-1 flex-col">
        <Empty className="flex-1 border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FolderGit2 />
            </EmptyMedia>
            <EmptyTitle>No forge connected</EmptyTitle>
            <EmptyDescription>Connect GitHub or GitLab to choose repositories to review.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button asChild>
              <Link to="/repositories?tab=connections">Connect a forge</Link>
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    )
  }

  if (repos.isError) {
    return (
      <Alert variant="destructive">
        <CircleAlert />
        <AlertTitle>Could not load repositories</AlertTitle>
        <AlertDescription>
          <p>{repos.error.message}</p>
          <Button size="sm" variant="outline" className="mt-2" onClick={() => repos.refetch()} disabled={repos.isFetching}>
            <RefreshCw className={repos.isFetching ? "animate-spin" : undefined} />
            Retry
          </Button>
        </AlertDescription>
      </Alert>
    )
  }

  if (!repos.data?.repos.length) {
    return (
      <div className="flex flex-1 flex-col">
        <Empty className="flex-1 border border-dashed">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <FolderGit2 />
            </EmptyMedia>
            <EmptyTitle>No repositories added</EmptyTitle>
            <EmptyDescription>
              {canManage
                ? "Choose which repositories Sentryward should review."
                : "A workspace admin chooses which repositories Sentryward reviews."}
            </EmptyDescription>
          </EmptyHeader>
          {canManage && (
            <EmptyContent>
              <Button onClick={() => setAdding(true)}>
                <Plus />
                Add repository
              </Button>
            </EmptyContent>
          )}
        </Empty>
        {sheet}
      </div>
    )
  }

  return (
    <div className="flex flex-1 flex-col gap-4">
      <RepoList
        repos={repos.data.repos}
        connections={connections}
        canManage={canManage}
        onAdd={() => setAdding(true)}
      />
      {sheet}
    </div>
  )
}
