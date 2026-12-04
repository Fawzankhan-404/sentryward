import { Link } from "react-router"
import { Info, KeyRound, MoreHorizontal, RefreshCw, RotateCw, ShieldAlert, Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { formatDate, timeAgo } from "@/lib/time"
import { cn } from "@/lib/utils"
import type { ApiKey } from "./api"
import { keyText } from "./format"
import type { ProviderState } from "./providerState"
import { LLM_PROVIDERS } from "./providers"

export function ProviderCell({ apiKey }: { apiKey: ApiKey }) {
  const provider = LLM_PROVIDERS[apiKey.provider]
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-background">
        <provider.icon className="size-4" aria-hidden />
      </span>
      <div className="min-w-0">
        <p className="truncate font-medium">{provider.label}</p>
        <p className="truncate text-xs text-muted-foreground" title={apiKey.baseUrl ?? undefined}>
          <span className="font-mono">{keyText(apiKey)}</span> · <span>{apiKey.baseUrl ?? "Official API"}</span>
        </p>
      </div>
    </div>
  )
}

export function UpdatedText({ apiKey, checkedAt }: { apiKey: ApiKey; checkedAt: number | null }) {
  return (
    <span className="text-xs text-muted-foreground">
      {apiKey.updatedAt && (
        <span title={new Date(apiKey.updatedAt).toLocaleString()}>Updated {formatDate(apiKey.updatedAt)}</span>
      )}
      {apiKey.updatedAt && checkedAt && " · "}
      {checkedAt && (
        <span title={new Date(checkedAt).toLocaleString()}>checked {timeAgo(new Date(checkedAt).toISOString())}</span>
      )}
    </span>
  )
}

function ProviderMenu({
  apiKey,
  canRecheck,
  onDetails,
  onRecheck,
  onReplace,
  onRemove,
}: {
  apiKey: ApiKey
  canRecheck: boolean
  onDetails: () => void
  onRecheck: () => void
  onReplace: () => void
  onRemove: () => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${LLM_PROVIDERS[apiKey.provider].label}`}>
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      {/* The shared menu matches its trigger's width, which is far too narrow for an icon button. */}
      <DropdownMenuContent align="end" className="w-max whitespace-nowrap">
        <DropdownMenuItem onSelect={onDetails}>
          <Info />
          Details
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onRecheck} disabled={!canRecheck}>
          <RotateCw />
          Check again
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onReplace}>
          <RefreshCw />
          Replace key
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onSelect={onRemove}>
          <Trash2 />
          Remove
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// The state's fix, so a row needing attention offers it without opening the menu.
function MainAction({
  provider,
  onDetails,
  onConnect,
}: {
  provider: ProviderState
  onDetails: () => void
  onConnect: () => void
}) {
  const { state, isFetching, recheck } = provider
  switch (state) {
    case "blocked":
      return (
        <Button size="sm" variant="outline" asChild>
          <Link to="/privacy">
            <ShieldAlert />
            Review policy
          </Link>
        </Button>
      )
    case "unreadable":
    case "rejected":
      return (
        <Button size="sm" onClick={onConnect}>
          <KeyRound />
          Replace key
        </Button>
      )
    case "unverified":
      return (
        <Button size="sm" onClick={recheck} disabled={isFetching}>
          <RotateCw className={cn(isFetching && "animate-spin")} />
          Check again
        </Button>
      )
    // Only stored keys are listed; Add connection connects the rest.
    case "server":
    case "none":
      return null
    case "checking":
    case "active":
      return (
        <Button size="sm" variant="outline" onClick={onDetails}>
          <Info />
          Details
        </Button>
      )
  }
}

export function ProviderButtons({
  apiKey,
  provider,
  onDetails,
  onConnect,
  onRemove,
}: {
  apiKey: ApiKey
  provider: ProviderState
  onDetails: () => void
  // Opens the key sheet to replace the stored key.
  onConnect: () => void
  onRemove: () => void
}) {
  return (
    <>
      <MainAction provider={provider} onDetails={onDetails} onConnect={onConnect} />
      {!["checking", "active"].includes(provider.state) && (
        <Button size="sm" variant="ghost" onClick={onDetails}>
          Details
        </Button>
      )}
      <ProviderMenu
        apiKey={apiKey}
        canRecheck={provider.checkable && !provider.isFetching}
        onDetails={onDetails}
        onRecheck={provider.recheck}
        onReplace={onConnect}
        onRemove={onRemove}
      />
    </>
  )
}
