import { useSearchParams } from "react-router"
import { FolderGit2, Plug } from "lucide-react"
import { PageHeader } from "@/components/PageHeader"
import { PageShell } from "@/components/PageShell"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useConnections } from "@/features/forge/api"
import { ConnectionsTab } from "@/pages/forge/ConnectionsTab"
import { RepositoriesTab } from "@/pages/forge/RepositoriesTab"

const TAB_ITEMS = [
  { value: "repositories", label: "Repositories", icon: FolderGit2 },
  { value: "connections", label: "Connections", icon: Plug },
] as const
type Tab = (typeof TAB_ITEMS)[number]["value"]
const TABS: readonly string[] = TAB_ITEMS.map((item) => item.value)

export function RepositoriesPage() {
  const { data, isPending } = useConnections()
  // ?tab= keeps the open tab linkable, e.g. /repositories?tab=connections.
  const [params, setParams] = useSearchParams()
  // The Connections tab was called Installation; old links still land on it.
  const requested = params.get("tab") === "installation" ? "connections" : params.get("tab")

  if (isPending) return null

  // Without a connection there are no repositories to pick, so start on setup.
  const fallback: Tab = data?.connections.length ? "repositories" : "connections"
  const tab = requested && TABS.includes(requested) ? (requested as Tab) : fallback

  return (
    <PageShell>
      <PageHeader
        title="Repositories"
        description="Connect GitHub or GitLab accounts and choose which repositories Sentryward reviews."
      />
      <Tabs className="flex-1" value={tab} onValueChange={(value) => setParams({ tab: value }, { replace: true })}>
        <TabsList>
          {TAB_ITEMS.map((item) => (
            <TabsTrigger key={item.value} value={item.value}>
              <item.icon />
              <span>{item.label}</span>
            </TabsTrigger>
          ))}
        </TabsList>
        <TabsContent value="repositories" className="flex flex-col">
          <RepositoriesTab />
        </TabsContent>
        <TabsContent value="connections" className="flex flex-col">
          <ConnectionsTab />
        </TabsContent>
      </Tabs>
    </PageShell>
  )
}
