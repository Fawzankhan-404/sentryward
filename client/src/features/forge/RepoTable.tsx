import { useMemo, useState } from "react"
import { Link } from "react-router"
import { useMutationState } from "@tanstack/react-query"
import { ExternalLink, Loader2, MoreHorizontal, SlidersHorizontal, Trash2 } from "lucide-react"
import { toast } from "sonner"
import { SortableHead } from "@/components/SortableHead"
import { SortControl } from "@/components/SortControl"
import { NoMatchesRow } from "@/components/TableFilters"
import { TablePagination } from "@/components/TablePagination"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Switch } from "@/components/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { hasOverrides } from "@/features/config/api"
import { StatusBadge, VerdictBadge } from "@/features/reviews/badges"
import { useIsBelowSm } from "@/hooks/use-mobile"
import { paginate, usePagination } from "@/hooks/use-pagination"
import { nextSort, type Sort } from "@/hooks/use-sort"
import { timeAgo } from "@/lib/time"
import { cn } from "@/lib/utils"
import {
  SET_REPO_ENABLED,
  useBulkRepos,
  useLastReviews,
  useRemoveRepo,
  useSetRepoEnabled,
  type BulkRepoAction,
  type ConnectionStatus,
  type ForgeRepo,
  type LastReview,
} from "./api"
import { ConnectionStatusBadge } from "./ConnectionStatusBadge"
import { PROVIDERS } from "./providers"

export type RepoSortKey = "repository" | "account" | "lastReview" | "settings" | "reviews"

const COLUMNS: { key: RepoSortKey; label: string }[] = [
  { key: "repository", label: "Repository" },
  { key: "account", label: "Account" },
  { key: "lastReview", label: "Last review" },
  { key: "settings", label: "Settings" },
  { key: "reviews", label: "Reviews" },
]

// The server takes at most this many repositories in one bulk request.
const MAX_BULK = 100

type LastReviews = Record<string, LastReview | undefined> | undefined

function sortValue(repo: ForgeRepo, key: RepoSortKey, lastReviews: LastReviews): string | number {
  switch (key) {
    case "repository":
      return repo.fullPath.toLowerCase()
    case "account":
      return `${repo.account.login} ${repo.account.host}`.toLowerCase()
    case "lastReview": {
      // Never reviewed sorts as the oldest.
      const review = lastReviews?.[repo.id]
      return review ? new Date(review.createdAt).getTime() : 0
    }
    case "settings":
      return hasOverrides(repo) ? 1 : 0
    case "reviews":
      return repo.enabled ? 1 : 0
  }
}

// With no column sorted, `repos` keeps the saved order it came in.
function sortRepos(repos: ForgeRepo[], sort: Sort<RepoSortKey>, lastReviews: LastReviews) {
  if (!sort) return repos
  const sign = sort.dir === "asc" ? 1 : -1
  return [...repos].sort((a, b) => {
    const left = sortValue(a, sort.key, lastReviews)
    const right = sortValue(b, sort.key, lastReviews)
    if (left !== right) return (left < right ? -1 : 1) * sign
    return a.fullPath.localeCompare(b.fullPath)
  })
}

function LastReviewLine({ repo, review }: { repo: ForgeRepo; review: LastReview | null | undefined }) {
  // Not known yet (still loading, or the request failed).
  if (review === undefined) return null
  if (!review) return <span className="text-muted-foreground">No reviews yet</span>
  return (
    <div className="flex min-w-0 items-center gap-2">
      {/* A verdict once the review finished; until then (or if it failed) its status. */}
      {review.verdict ? <VerdictBadge verdict={review.verdict} /> : <StatusBadge status={review.status} />}
      <Link
        to={`/reviews/${review.id}`}
        className="truncate text-muted-foreground hover:text-foreground hover:underline"
        title={new Date(review.createdAt).toLocaleString()}
      >
        {PROVIDERS[repo.account.provider].changeLabel(review.number)} · {timeAgo(review.createdAt)}
      </Link>
    </div>
  )
}

// The name, the badges that need attention, and where it lives. A healthy
// connection says nothing here: the badge only appears when it needs action.
function RepoName({
  repo,
  status,
  showAccount,
}: {
  repo: ForgeRepo
  status: ConnectionStatus | undefined
  // The table has an Account column; the stacked layout does not.
  showAccount: boolean
}) {
  const provider = PROVIDERS[repo.account.provider]
  return (
    <div className="flex min-w-0 items-start gap-2">
      <span
        className={cn(
          "flex size-8 shrink-0 items-center justify-center rounded-md border bg-background",
          !repo.enabled && "opacity-50",
        )}
      >
        <provider.icon className="size-4" aria-hidden />
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <a
            href={repo.webUrl}
            target="_blank"
            rel="noreferrer"
            className={cn(
              "flex min-w-0 items-center gap-1 font-medium hover:underline",
              !repo.enabled && "text-muted-foreground",
            )}
          >
            <span className="truncate">{repo.fullPath}</span>
            <ExternalLink className="size-3 shrink-0 text-muted-foreground" aria-hidden />
          </a>
          {!repo.enabled && <Badge variant="outline">Reviews off</Badge>}
          {status && status !== "active" && <ConnectionStatusBadge status={status} />}
        </div>
        <p className="truncate text-xs text-muted-foreground">
          {showAccount && <span>{repo.account.login} · </span>}
          <span className="font-mono">{repo.defaultBranch}</span>
        </p>
      </div>
    </div>
  )
}

function SettingsLink({ repo }: { repo: ForgeRepo }) {
  // Matches the "Overrides" badge on the Configuration page.
  const custom = hasOverrides(repo)
  return (
    <Link
      to={`/configuration?repo=${repo.id}`}
      className={cn("text-sm hover:underline", custom ? "font-medium" : "text-muted-foreground")}
    >
      {custom ? "Custom" : "Global"}
    </Link>
  )
}

function RepoActions({ repo, canManage, onRemove }: { repo: ForgeRepo; canManage: boolean; onRemove: () => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${repo.fullPath}`}>
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      {/* The shared menu matches its trigger's width, which is far too narrow for an icon button. */}
      <DropdownMenuContent align="end" className="w-max whitespace-nowrap">
        <DropdownMenuItem asChild>
          <Link to={`/configuration?repo=${repo.id}`}>
            <SlidersHorizontal />
            Review settings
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

function ReviewsSwitch({
  repo,
  canManage,
  toggling,
  onToggle,
}: {
  repo: ForgeRepo
  canManage: boolean
  toggling: boolean
  onToggle: (enabled: boolean) => void
}) {
  return (
    <Switch
      checked={repo.enabled}
      onCheckedChange={onToggle}
      aria-label={`Reviews for ${repo.fullPath}`}
      disabled={!canManage || toggling}
    />
  )
}

function BulkBar({
  count,
  pending,
  onAction,
  onClear,
}: {
  count: number
  pending: boolean
  onAction: (action: BulkRepoAction) => void
  onClear: () => void
}) {
  const tooMany = count > MAX_BULK
  const disabled = pending || tooMany
  return (
    <div
      role="region"
      aria-label="Bulk actions"
      className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/50 px-3 py-2 text-sm"
    >
      <span className="font-medium tabular-nums" aria-live="polite">
        {count} selected
      </span>
      {tooMany && <span className="text-muted-foreground">Select at most {MAX_BULK} at a time.</span>}
      <div className="ml-auto flex flex-wrap items-center gap-2">
        {pending && <Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden />}
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => onAction("enable")}>
          Enable reviews
        </Button>
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => onAction("disable")}>
          Disable reviews
        </Button>
        <Button size="sm" variant="outline" disabled={disabled} onClick={() => onAction("remove")}>
          <Trash2 />
          Remove
        </Button>
        <Button size="sm" variant="ghost" disabled={pending} onClick={onClear}>
          Clear
        </Button>
      </div>
    </div>
  )
}

// One dialog for removing one repository or a selection: a single one keeps
// its own route, so its failure message stays specific.
function RemoveReposDialog({
  repos,
  onOpenChange,
  onRemoved,
}: {
  repos: ForgeRepo[] | null
  onOpenChange: (open: boolean) => void
  onRemoved: () => void
}) {
  const removeOne = useRemoveRepo()
  const bulk = useBulkRepos()
  const pending = removeOne.isPending || bulk.isPending
  const single = repos?.length === 1 ? repos[0]! : null

  async function onRemove() {
    if (!repos?.length) return
    try {
      if (single) await removeOne.mutateAsync(single)
      else await bulk.mutateAsync({ action: "remove", repos })
      onOpenChange(false)
      onRemoved()
      toast.success(single ? `Removed ${single.fullPath}` : `Removed ${repos.length} repositories`)
    } catch {
      toast.error(single ? "Could not remove the repository" : "Could not remove the repositories")
    }
  }

  return (
    <Dialog open={repos !== null} onOpenChange={onOpenChange}>
      <DialogContent>
        {repos && (
          <>
            <DialogHeader>
              <DialogTitle>{single ? `Remove ${single.fullPath}?` : `Remove ${repos.length} repositories?`}</DialogTitle>
              <DialogDescription>
                Sentryward will stop reviewing {single ? "it" : "them"} and remove {single ? "its webhook" : "their webhooks"}.{" "}
                {single ? "Its" : "Their"} review history is deleted too. This cannot be undone.
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline">
                  Cancel
                </Button>
              </DialogClose>
              <Button variant="destructive" onClick={onRemove} disabled={pending}>
                {pending && <Loader2 className="animate-spin" />}
                {single ? "Remove repository" : `Remove ${repos.length} repositories`}
              </Button>
            </DialogFooter>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}

export function RepoTable({
  repos,
  statuses,
  canManage,
}: {
  // Filtered, in the saved order.
  repos: ForgeRepo[]
  // Each connection's credential check, by connection id.
  statuses: Record<string, ConnectionStatus | undefined>
  canManage: boolean
}) {
  const cards = useIsBelowSm()
  const lastReviews = useLastReviews()
  const setEnabled = useSetRepoEnabled()
  const bulk = useBulkRepos()
  const pagination = usePagination("repo")
  const [sort, setSort] = useState<Sort<RepoSortKey>>(null)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [removing, setRemoving] = useState<ForgeRepo[] | null>(null)
  // Every repository with a save in flight, not just the latest one toggled:
  // a second toggle on the same row before the first returns could finish
  // first and leave the switch showing the wrong state.
  const pendingIds = useMutationState({
    filters: { mutationKey: SET_REPO_ENABLED, status: "pending" },
    select: (mutation) => (mutation.state.variables as { repo: ForgeRepo } | undefined)?.repo.id,
  })
  const toggling = new Set(pendingIds)

  const sorted = useMemo(() => sortRepos(repos, sort, lastReviews.data?.lastReviews), [repos, sort, lastReviews.data])
  const page = paginate(sorted, pagination.page, pagination.size)
  // Selected rows the current filters still show; hidden ones are not acted on.
  const chosen = sorted.filter((repo) => selected.has(repo.id))

  // Missing from a loaded map means no review yet.
  const lastReviewOf = (repo: ForgeRepo) =>
    lastReviews.data ? (lastReviews.data.lastReviews[repo.id] ?? null) : undefined

  async function toggle(repo: ForgeRepo, enabled: boolean) {
    try {
      const { webhook } = await setEnabled.mutateAsync({ repo, enabled })
      // Manual reviews still work; say why automatic ones do not.
      if (webhook && !webhook.active) toast.warning(webhook.error ?? "Automatic reviews are unavailable")
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not update the repository")
    }
  }

  function setRowSelected(id: string, checked: boolean) {
    setSelected((current) => {
      const next = new Set(current)
      if (checked) next.add(id)
      else next.delete(id)
      return next
    })
  }

  const pageIds = page.rows.map((repo) => repo.id)
  const pageSelected = pageIds.filter((id) => selected.has(id)).length
  const headerChecked = pageSelected === 0 ? false : pageSelected === pageIds.length ? true : "indeterminate"

  function setPageSelected(checked: boolean) {
    setSelected((current) => {
      const next = new Set(current)
      for (const id of pageIds) {
        if (checked) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }

  async function onBulk(action: BulkRepoAction) {
    if (action === "remove") {
      setRemoving(chosen)
      return
    }
    try {
      const { results } = await bulk.mutateAsync({ action, repos: chosen })
      const byId = new Map(chosen.map((repo) => [repo.id, repo]))
      for (const { id, webhook } of results) {
        if (webhook && !webhook.active) {
          toast.warning(`${byId.get(id)?.fullPath ?? "Repository"}: ${webhook.error ?? "Automatic reviews are unavailable"}`)
        }
      }
      const noun = results.length === 1 ? "repository" : "repositories"
      toast.success(`Reviews ${action === "enable" ? "enabled" : "disabled"} for ${results.length} ${noun}`)
      setSelected(new Set())
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not update the repositories")
    }
  }

  const bulkBar = canManage && chosen.length > 0 && (
    <BulkBar count={chosen.length} pending={bulk.isPending} onAction={onBulk} onClear={() => setSelected(new Set())} />
  )

  const footer = (
    <TablePagination
      page={page.page}
      size={pagination.size}
      total={page.total}
      onPageChange={pagination.setPage}
      onSizeChange={pagination.setSize}
    />
  )

  const dialog = (
    <RemoveReposDialog
      repos={removing}
      onOpenChange={(open) => !open && setRemoving(null)}
      onRemoved={() => setSelected(new Set())}
    />
  )

  // Below `sm` the columns become a stacked card per repository, so the list
  // reflows at 320px instead of scrolling sideways (WCAG 1.4.10).
  if (cards) {
    return (
      <div className="flex flex-col gap-3">
        {bulkBar}
        <Card>
          <CardContent>
            <SortControl columns={COLUMNS} defaultLabel="Saved order" sort={sort} onSortChange={setSort} />
            {page.rows.length ? (
              <ul aria-label="Repositories">
                {page.rows.map((repo) => (
                  <li key={repo.id} aria-label={repo.fullPath} className="flex flex-col gap-2 border-b py-3 last:border-0">
                    <div className="flex items-start gap-2">
                      {canManage && (
                        <Checkbox
                          className="mt-2"
                          checked={selected.has(repo.id)}
                          onCheckedChange={(checked) => setRowSelected(repo.id, checked === true)}
                          aria-label={`Select ${repo.fullPath}`}
                        />
                      )}
                      <div className="min-w-0 flex-1">
                        <RepoName repo={repo} status={statuses[repo.connectionId]} showAccount />
                      </div>
                      <RepoActions repo={repo} canManage={canManage} onRemove={() => setRemoving([repo])} />
                    </div>
                    <LastReviewLine repo={repo} review={lastReviewOf(repo)} />
                    <div className="flex items-center justify-between gap-2">
                      <SettingsLink repo={repo} />
                      <ReviewsSwitch
                        repo={repo}
                        canManage={canManage}
                        toggling={toggling.has(repo.id)}
                        onToggle={(enabled) => toggle(repo, enabled)}
                      />
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="py-8 text-center text-muted-foreground">No repositories match your filters.</p>
            )}
            {footer}
          </CardContent>
        </Card>
        {dialog}
      </div>
    )
  }

  const colSpan = COLUMNS.length + (canManage ? 2 : 1)

  return (
    <div className="flex flex-col gap-3">
      {bulkBar}
      <Card>
        <CardContent>
          <Table aria-label="Repositories">
            <TableHeader>
              <TableRow>
                {canManage && (
                  <TableHead className="w-8">
                    <Checkbox
                      checked={headerChecked}
                      onCheckedChange={(checked) => setPageSelected(checked === true)}
                      disabled={!pageIds.length}
                      aria-label="Select all repositories on this page"
                    />
                  </TableHead>
                )}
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
              {!page.rows.length && <NoMatchesRow colSpan={colSpan}>No repositories match your filters.</NoMatchesRow>}
              {page.rows.map((repo) => (
                <TableRow
                  key={repo.id}
                  aria-label={repo.fullPath}
                  data-state={selected.has(repo.id) ? "selected" : undefined}
                >
                  {canManage && (
                    <TableCell>
                      <Checkbox
                        checked={selected.has(repo.id)}
                        onCheckedChange={(checked) => setRowSelected(repo.id, checked === true)}
                        aria-label={`Select ${repo.fullPath}`}
                      />
                    </TableCell>
                  )}
                  <TableCell className="max-w-sm">
                    <RepoName repo={repo} status={statuses[repo.connectionId]} showAccount={false} />
                  </TableCell>
                  <TableCell className="text-muted-foreground" title={repo.account.host}>
                    {repo.account.login}
                  </TableCell>
                  <TableCell className="max-w-xs">
                    <LastReviewLine repo={repo} review={lastReviewOf(repo)} />
                  </TableCell>
                  <TableCell>
                    <SettingsLink repo={repo} />
                  </TableCell>
                  <TableCell>
                    <ReviewsSwitch
                      repo={repo}
                      canManage={canManage}
                      toggling={toggling.has(repo.id)}
                      onToggle={(enabled) => toggle(repo, enabled)}
                    />
                  </TableCell>
                  <TableCell>
                    <RepoActions repo={repo} canManage={canManage} onRemove={() => setRemoving([repo])} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {footer}
        </CardContent>
      </Card>
      {dialog}
    </div>
  )
}
