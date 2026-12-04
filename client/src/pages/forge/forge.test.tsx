import { describe, expect, it, vi } from "vitest"
import { screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { App } from "@/App"
import { jsonResponse, renderWithProviders } from "@/test/renderWithProviders"
import { mockApi, testUser, testWorkspaces } from "@/test/apiRoutes"
import { PROVIDER_IDS, PROVIDERS } from "@/features/forge/providers"
import { setViewportWidth } from "@/test/viewport"

const gitlabConnection = {
  id: "c1",
  provider: "gitlab",
  host: "gitlab.com",
  kind: "token",
  accountLogin: "dev",
  createdAt: "2026-03-14T12:00:00.000Z",
  createdBy: { name: "Dev", email: "dev@example.com" },
  repositoryCount: 3,
  credentialsRejectedAt: null,
}

async function openAddConnection() {
  await userEvent.click(await screen.findByRole("button", { name: "Add connection" }))
}

// Each connection is a table row named after its account.
function card(account: string) {
  return within(screen.getByRole("table", { name: "Connections" })).getByRole("row", { name: account })
}

async function findCard(account: string) {
  return within(await screen.findByRole("table", { name: "Connections" })).findByRole("row", { name: account })
}

// Every row but the header.
const accounts = () =>
  within(screen.getByRole("table", { name: "Connections" }))
    .queryAllByRole("row")
    .slice(1)
    .map((row) => row.getAttribute("aria-label"))
    // The "no matches" row has no name.
    .filter(Boolean)

async function chooseFilter(label: string, option: string) {
  await userEvent.click(screen.getByRole("button", { name: "Filters" }))
  await userEvent.click(await screen.findByRole("combobox", { name: label }))
  await userEvent.click(screen.getByRole("option", { name: option }))
}

async function clearFilters() {
  await userEvent.click(screen.getByRole("button", { name: "Clear filters" }))
  await userEvent.keyboard("{Escape}")
}

async function openRowAction(account: string, action: string) {
  await userEvent.click(await screen.findByRole("button", { name: `Actions for ${account}` }))
  await userEvent.click(await screen.findByRole("menuitem", { name: action }))
}

async function chooseProvider(label: string) {
  await userEvent.click(screen.getByRole("combobox", { name: "Provider" }))
  await userEvent.click(screen.getByRole("option", { name: label }))
}

async function chooseHosting(label: string) {
  await userEvent.click(screen.getByRole("radio", { name: label }))
}

const asMember = testWorkspaces.map((workspace) => ({ ...workspace, role: "member" }))
const memberRoutes = {
  "GET /api/auth/me": { user: testUser, workspaces: asMember },
  "GET /api/workspaces": { workspaces: asMember },
}

describe("Connections page", () => {
  it("offers one Add connection button when nothing is connected", async () => {
    mockApi({ "GET /api/connections": { connections: [], availableApps: ["github"] } })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })

    expect(await screen.findByText("No connections yet")).toBeInTheDocument()
    await openAddConnection()

    expect(screen.getByRole("combobox", { name: "Provider" })).toHaveTextContent("GitHub")
    expect(screen.getByRole("radiogroup", { name: "Hosting" })).toBeInTheDocument()
    expect(screen.getByRole("radio", { name: "GitHub.com" })).toBeChecked()
    expect(screen.getByRole("radio", { name: "Self-hosted" })).not.toBeChecked()
    // Each card says what it means.
    expect(screen.getByRole("radio", { name: "Self-hosted" })).toHaveAccessibleDescription(
      "GitHub Enterprise Server on your own domain",
    )
    expect(screen.getByRole("link", { name: "Install GitHub App" })).toHaveAttribute(
      "href",
      "/api/connections/github/install",
    )
  })

  it("offers every registered provider and its self-hosted option", async () => {
    mockApi({ "GET /api/connections": { connections: [], availableApps: ["github"] } })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })

    await openAddConnection()

    await userEvent.click(screen.getByRole("combobox", { name: "Provider" }))
    const options = screen.getAllByRole("option")
    expect(options.map((option) => option.textContent)).toEqual(PROVIDER_IDS.map((id) => PROVIDERS[id].label))
    await userEvent.keyboard("{Escape}")

    for (const id of PROVIDER_IDS) {
      await chooseProvider(PROVIDERS[id].label)
      expect(screen.getByRole("combobox", { name: "Provider" })).toHaveTextContent(PROVIDERS[id].label)
      const hosting = screen.queryByRole("radiogroup", { name: "Hosting" })
      expect(Boolean(hosting)).toBe(Boolean(PROVIDERS[id].hosting.selfHosted))
    }
  })

  it("validates the GitLab form before calling the API", async () => {
    const fetchSpy = mockApi({ "GET /api/connections": { connections: [], availableApps: [] } })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })

    await openAddConnection()
    expect(screen.getByText("The GitHub App is not configured on this server.")).toBeInTheDocument()
    await chooseProvider("GitLab")
    expect(screen.queryByLabelText("Host")).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Connect GitLab" }))

    expect(await screen.findByText("Token is required")).toBeInTheDocument()
    expect(fetchSpy.mock.calls.some(([url]) => String(url).endsWith("/connections/gitlab"))).toBe(false)
  })

  it("offers GitLab OAuth on the option matching the server's OAuth host", async () => {
    mockApi({
      "GET /api/connections": { connections: [], availableApps: ["gitlab"], oauthHosts: { gitlab: "gitlab.acme.com" } },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })

    await openAddConnection()
    await chooseProvider("GitLab")
    expect(screen.queryByRole("link", { name: "Connect with GitLab" })).not.toBeInTheDocument()

    // Without OAuth the token form is the only way in.
    expect(screen.getByLabelText("Access token")).toBeInTheDocument()

    await chooseHosting("Self-hosted")
    expect(screen.getByRole("link", { name: "Connect with GitLab" })).toHaveAttribute(
      "href",
      "/api/connections/gitlab/oauth/start",
    )
    expect(screen.getByText(/Signs in on gitlab\.acme\.com/)).toBeInTheDocument()
    // OAuth leads; the token form waits behind a link.
    expect(screen.queryByLabelText("Access token")).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Use an access token instead" }))
    expect(screen.getByLabelText("Access token")).toBeInTheDocument()
  })

  it("offers GitLab OAuth on GitLab.com and hides it when the server has no OAuth app", async () => {
    mockApi({
      "GET /api/connections": { connections: [], availableApps: ["gitlab"], oauthHosts: { gitlab: "gitlab.com" } },
    })
    const { unmount } = renderWithProviders(<App />, { route: "/repositories?tab=connections" })

    await openAddConnection()
    await chooseProvider("GitLab")
    expect(screen.getByRole("link", { name: "Connect with GitLab" })).toBeInTheDocument()
    unmount()

    mockApi({ "GET /api/connections": { connections: [], availableApps: [] } })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })
    await openAddConnection()
    await chooseProvider("GitLab")
    expect(screen.queryByRole("link", { name: "Connect with GitLab" })).not.toBeInTheDocument()
  })

  it("asks self-hosted GitLab for a host and shows a field error from the server", async () => {
    mockApi({
      "GET /api/connections": { connections: [], availableApps: ["github"] },
      "POST /api/connections/gitlab": () =>
        jsonResponse(400, { message: "Validation failed", errors: { host: ["Enter a host such as gitlab.com"] } }),
    })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })

    await openAddConnection()
    await chooseProvider("GitLab")
    await chooseHosting("Self-hosted")
    await userEvent.click(screen.getByRole("button", { name: "Connect GitLab" }))
    expect(await screen.findByText("Host is required")).toBeInTheDocument()

    await userEvent.type(screen.getByLabelText("Host"), "gitlab.acme.com/group")
    await userEvent.type(screen.getByLabelText("Access token"), "glpat-x")
    await userEvent.click(screen.getByRole("button", { name: "Connect GitLab" }))

    expect(await screen.findByText("Enter a host such as gitlab.com")).toBeInTheDocument()
  })

  it("connects self-hosted GitHub with a host and token", async () => {
    let body: unknown
    mockApi({
      "GET /api/connections": { connections: [], availableApps: ["github"] },
      "POST /api/connections/github": (init?: RequestInit) => {
        body = JSON.parse(String(init?.body))
        return jsonResponse(201, {
          connection: { id: "c2", provider: "github", host: "ghe.acme.com", kind: "token", accountLogin: "dev", createdAt: "", createdBy: { name: "Dev", email: "dev@example.com" } },
        })
      },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })

    await openAddConnection()
    await chooseHosting("Self-hosted")
    await userEvent.type(screen.getByLabelText("Host"), "ghe.acme.com")
    await userEvent.type(screen.getByLabelText("Access token"), "ghp_x")
    await userEvent.click(screen.getByRole("button", { name: "Connect GitHub" }))

    await waitFor(() => expect(body).toEqual({ host: "ghe.acme.com", token: "ghp_x" }))
  })

  it("shows whether each connection is active, who added it and when", async () => {
    mockApi({
      "GET /api/connections": {
        connections: [gitlabConnection, { ...gitlabConnection, id: "c2", accountLogin: "old", repositoryCount: 1 }],
        availableApps: [],
      },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/connections/c2/status": { status: "revoked" },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })

    const active = await screen.findByTitle("The forge accepts the stored credentials")
    expect(active).toHaveTextContent("Active")
    expect(active).toHaveClass("text-emerald-700")
    const inactive = await screen.findByTitle(/rejected the stored credentials/)
    expect(inactive).toHaveTextContent("Inactive")
    expect(inactive).toHaveClass("text-destructive")
    const created = new Date(gitlabConnection.createdAt).toLocaleDateString(undefined, { dateStyle: "medium" })
    expect(screen.getAllByText(created)).toHaveLength(2)
    expect(screen.getAllByText("Dev")[0]).toHaveAttribute("title", "dev@example.com")
    expect(within(card("dev")).getByText("3 repositories")).toBeInTheDocument()
    expect(within(card("old")).getByText("1 repository")).toBeInTheDocument()
  })

  it("links a connection's repository count to its repositories", async () => {
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: [] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": { repos: [addedRepo("r1", "team/web")] },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })

    await screen.findByRole("table", { name: "Connections" })
    await userEvent.click(within(card("dev")).getByRole("link", { name: "3 repositories" }))

    expect(await screen.findByRole("tab", { name: "Repositories", selected: true })).toBeInTheDocument()
    expect(await screen.findByRole("button", { name: "Remove Account filter" })).toBeInTheDocument()
  })

  it("keeps search and filters out of the way until there are more than five connections", async () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ ...gitlabConnection, id: `c${index}`, accountLogin: `acct${index}` }))
    mockApi({ "GET /api/connections": { connections: many(2), availableApps: [] } })
    const { unmount } = renderWithProviders(<App />, { route: "/repositories?tab=connections" })
    await findCard("acct1")
    expect(screen.queryByRole("searchbox", { name: "Search connections" })).not.toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Filters" })).not.toBeInTheDocument()
    // Reordering is gone: the cards keep the saved order with no handles.
    expect(screen.queryByRole("button", { name: /^Reorder/ })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Add connection" })).toBeInTheDocument()
    unmount()

    mockApi({ "GET /api/connections": { connections: many(6), availableApps: [] } })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })
    expect(await screen.findByRole("searchbox", { name: "Search connections" })).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Filters" })).toBeInTheDocument()
  })

  it("sorts connections by account and by status", async () => {
    mockApi({
      "GET /api/connections": {
        connections: [
          { ...gitlabConnection, id: "c1", accountLogin: "bravo" },
          { ...gitlabConnection, id: "c2", accountLogin: "alpha" },
          { ...gitlabConnection, id: "c3", accountLogin: "charlie" },
        ],
        availableApps: [],
      },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/connections/c2/status": { status: "revoked" },
      "GET /api/connections/c3/status": { status: "active" },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })
    await findCard("alpha")
    // The saved order until a column is sorted.
    expect(accounts()).toEqual(["bravo", "alpha", "charlie"])

    await userEvent.click(screen.getByRole("button", { name: "Account" }))
    expect(accounts()).toEqual(["alpha", "bravo", "charlie"])

    await within(card("alpha")).findByText("Inactive")
    await userEvent.click(screen.getByRole("button", { name: "Status" }))
    // Healthy first, rejected credentials last.
    expect(accounts()).toEqual(["bravo", "charlie", "alpha"])
  })

  it("stacks connections on phones", async () => {
    setViewportWidth(375)
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: [] },
      "GET /api/connections/c1/status": { status: "active" },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })

    const item = await within(await screen.findByRole("list", { name: "Connections" })).findByRole("listitem", { name: "dev" })
    expect(within(item).getByRole("link", { name: "3 repositories" })).toBeInTheDocument()
    expect(screen.queryByRole("table", { name: "Connections" })).not.toBeInTheDocument()
    expect(screen.getByRole("combobox", { name: "Sort by" })).toBeInTheDocument()
  })

  it("lets members look at connections but not add, remove or reconnect them", async () => {
    mockApi({
      ...memberRoutes,
      "GET /api/connections": {
        connections: [{ ...gitlabConnection, credentialsRejectedAt: "2026-03-20T00:00:00.000Z" }],
        availableApps: ["github"],
      },
      "GET /api/connections/c1/status": { status: "revoked" },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })

    const dev = await findCard("dev")
    await within(dev).findByText("Inactive")
    expect(screen.queryByRole("button", { name: "Add connection" })).not.toBeInTheDocument()
    expect(within(dev).queryByRole("button", { name: "Reconnect" })).not.toBeInTheDocument()
    expect(within(dev).getByRole("link", { name: "3 repositories" })).toBeInTheDocument()
    await userEvent.click(within(dev).getByRole("button", { name: "Actions for dev" }))
    expect(await screen.findByRole("menuitem", { name: "Details" })).toBeInTheDocument()
    expect(screen.queryByRole("menuitem", { name: "Remove" })).not.toBeInTheDocument()
  })

  it("reconnects a connection whose credentials were rejected", async () => {
    mockApi({
      "GET /api/connections": {
        connections: [{ ...gitlabConnection, host: "gitlab.acme.com", credentialsRejectedAt: "2026-03-20T00:00:00.000Z" }],
        availableApps: [],
      },
      "GET /api/connections/c1/status": { status: "revoked" },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })

    await userEvent.click(await within(await findCard("dev")).findByRole("button", { name: "Reconnect" }))

    const sheet = await screen.findByRole("dialog")
    expect(within(sheet).getByRole("heading", { name: "Reconnect dev" })).toBeInTheDocument()
    expect(within(sheet).getByRole("combobox", { name: "Provider" })).toHaveTextContent("GitLab")
    expect(within(sheet).getByRole("radio", { name: "Self-hosted" })).toBeChecked()
    expect(within(sheet).getByRole("textbox", { name: "Host" })).toHaveValue("gitlab.acme.com")
  })

  it("shows a connection's details in a sheet", async () => {
    let statusChecks = 0
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: [] },
      "GET /api/connections/c1/status": () => {
        statusChecks++
        return jsonResponse(200, { status: "active" })
      },
      "GET /api/connections/c1": {
        connection: { ...gitlabConnection, installationId: null, updatedAt: "2026-03-15T12:00:00.000Z" },
        repositories: [
          {
            id: "r1",
            fullPath: "acme/api",
            defaultBranch: "main",
            webUrl: "https://gitlab.com/acme/api",
            webhook: { active: true },
          },
        ],
        reviews: {
          total: 1,
          recent: [
            {
              id: "j1",
              number: 7,
              status: "completed",
              verdict: "pass",
              createdAt: "2026-03-15T12:00:00.000Z",
              repository: { fullPath: "acme/api", provider: "gitlab" },
            },
          ],
        },
      },
    })
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })

    await openRowAction("dev", "Details")
    const sheet = await screen.findByRole("dialog")

    expect(await within(sheet).findByRole("link", { name: /acme\/api$/ })).toHaveAttribute(
      "href",
      "https://gitlab.com/acme/api",
    )
    expect(within(sheet).getByText("Webhook active")).toBeInTheDocument()
    expect(within(sheet).getByRole("link", { name: /acme\/api !7/ })).toHaveAttribute("href", "/reviews/j1")
    expect(within(sheet).getByText("gitlab.com")).toBeInTheDocument()

    await userEvent.click(within(sheet).getByRole("button", { name: "Copy connection id" }))
    expect(writeText).toHaveBeenCalledWith("c1")

    const checksBefore = statusChecks
    await userEvent.click(within(sheet).getByRole("button", { name: "Check again" }))
    await waitFor(() => expect(statusChecks).toBe(checksBefore + 1))
  })

  it("asks for confirmation before removing a connection", async () => {
    let deleted = false
    mockApi({
      "GET /api/connections": () => jsonResponse(200, { connections: deleted ? [] : [gitlabConnection], availableApps: ["github"] }),
      "GET /api/connections/c1/status": { status: "active" },
      "DELETE /api/connections/c1": () => {
        deleted = true
        return new Response(null, { status: 204 })
      },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })

    expect(await screen.findByText("GitLab token")).toBeInTheDocument()
    await openRowAction("dev", "Remove")
    let dialog = await screen.findByRole("dialog")
    expect(within(dialog).getByRole("heading", { name: "Remove dev?" })).toBeInTheDocument()
    expect(deleted).toBe(false)

    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(deleted).toBe(false)
    expect(screen.getByText("GitLab token")).toBeInTheDocument()

    await openRowAction("dev", "Remove")
    dialog = await screen.findByRole("dialog")
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove connection" }))

    await waitFor(() => expect(deleted).toBe(true))
    expect(await screen.findByText("No connections yet")).toBeInTheDocument()
  })
  it("opens the Repositories tab filtered to the connection to manage", async () => {
    mockApi({
      "GET /api/connections": {
        connections: [gitlabConnection, { ...gitlabConnection, id: "c2", accountLogin: "old" }],
        availableApps: [],
      },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/connections/c2/status": { status: "active" },
      "GET /api/repos": {
        repos: [
          addedRepo("r1", "team/web"),
          addedRepo("r2", "old/api", { connectionId: "c2", account: { login: "old", provider: "gitlab", host: "gitlab.com" } }),
        ],
      },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })

    await openRowAction("old", "Manage repositories")

    expect(await screen.findByRole("tab", { name: "Repositories", selected: true })).toBeInTheDocument()
    expect(await screen.findByRole("link", { name: "old/api" })).toBeInTheDocument()
    expect(screen.queryByRole("link", { name: "team/web" })).not.toBeInTheDocument()

    const chip = screen.getByRole("button", { name: "Remove Account filter" })
    expect(chip.parentElement).toHaveTextContent("Account: old (gitlab.com)")
    await userEvent.click(chip)
    expect(screen.getByRole("link", { name: "team/web" })).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Remove Account filter" })).not.toBeInTheDocument()
  })

  it("shows the managed account as a filter even with one connection", async () => {
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: [] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": { repos: [addedRepo("r1", "team/web")] },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })

    await openRowAction("dev", "Manage repositories")

    const chip = await screen.findByRole("button", { name: "Remove Account filter" })
    expect(chip.parentElement).toHaveTextContent("Account: dev (gitlab.com)")
    expect(screen.getByRole("link", { name: "team/web" })).toBeInTheDocument()
  })

  it("offers every forge kind as a filter, not only the ones connected", async () => {
    const six = Array.from({ length: 6 }, (_, index) => ({ ...gitlabConnection, id: `c${index}`, accountLogin: `acct${index}` }))
    mockApi({ "GET /api/connections": { connections: six, availableApps: [] } })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })
    await findCard("acct5")

    await userEvent.click(screen.getByRole("button", { name: "Filters" }))
    await userEvent.click(await screen.findByRole("combobox", { name: "Forge" }))
    const options = screen.getAllByRole("option").map((option) => option.textContent)
    expect(options).toEqual(["All forges", "GitHub App", "GitHub token", "GitLab token", "GitLab OAuth"])
    expect(screen.getByRole("option", { name: "GitHub App" }).querySelector("svg")).toBeInTheDocument()
  })

  it("searches and filters the connections table", async () => {
    mockApi({
      "GET /api/connections": {
        connections: [
          gitlabConnection,
          { ...gitlabConnection, id: "c2", accountLogin: "old", host: "gitlab.example.com" },
          { ...gitlabConnection, id: "c3", provider: "github", host: "github.com", kind: "github_app", accountLogin: "acme" },
          // Filters only show past five connections.
          ...["f1", "f2", "f3"].map((login) => ({ ...gitlabConnection, id: login, accountLogin: login })),
        ],
        availableApps: [],
      },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/connections/c2/status": { status: "revoked" },
      "GET /api/connections/c3/status": { status: "active" },
      "GET /api/connections/f1/status": { status: "active" },
      "GET /api/connections/f2/status": { status: "active" },
      "GET /api/connections/f3/status": { status: "active" },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=connections" })
    await screen.findByText("acme")

    const search = screen.getByRole("searchbox", { name: "Search connections" })
    await userEvent.type(search, "gitlab.example")
    expect(accounts()).toEqual(["old"])
    await userEvent.type(search, "-nothing")
    expect(screen.getByText("No connections match your filters.")).toBeInTheDocument()
    await userEvent.clear(search)
    expect(accounts()).toEqual(["dev", "old", "acme", "f1", "f2", "f3"])

    await chooseFilter("Forge", "GitHub App")
    expect(accounts()).toEqual(["acme"])
    await userEvent.keyboard("{Escape}")
    const chip = screen.getByRole("button", { name: "Remove Forge filter" })
    expect(chip.parentElement).toHaveTextContent("Forge: GitHub App")
    await userEvent.click(chip)
    expect(accounts()).toEqual(["dev", "old", "acme", "f1", "f2", "f3"])
    expect(screen.queryByRole("button", { name: "Remove Forge filter" })).not.toBeInTheDocument()

    await screen.findByTitle(/rejected the stored credentials/)
    await chooseFilter("Status", "Inactive")
    expect(accounts()).toEqual(["old"])
  })
})

const addedRepo = (id: string, fullPath: string, extra: Record<string, unknown> = {}) => ({
  id,
  connectionId: "c1",
  account: { login: "dev", provider: "gitlab", host: "gitlab.com" },
  externalId: id,
  fullPath,
  defaultBranch: "main",
  webUrl: `https://gitlab.com/${fullPath}`,
  enabled: true,
  settings: {},
  position: null,
  ...extra,
})

describe("Repositories page", () => {
  it("points to Connections when nothing is connected", async () => {
    mockApi({ "GET /api/connections": { connections: [], availableApps: ["github"] } })
    renderWithProviders(<App />, { route: "/repositories?tab=repositories" })

    expect(await screen.findByText("No forge connected")).toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Connect a forge" })).toHaveAttribute(
      "href",
      "/repositories?tab=connections",
    )
  })

  it("opens on Connections when nothing is connected", async () => {
    mockApi({ "GET /api/connections": { connections: [], availableApps: ["github"] } })
    renderWithProviders(<App />, { route: "/repositories" })

    expect(await screen.findByRole("tab", { name: "Connections" })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByText("No connections yet")).toBeInTheDocument()
  })

  it("has one sidebar entry and switches between its tabs", async () => {
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: ["github"] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": { repos: [] },
    })
    renderWithProviders(<App />, { route: "/repositories" })

    expect(await screen.findByText("No repositories added")).toBeInTheDocument()
    expect(screen.getByRole("tab", { name: "Repositories" })).toHaveAttribute("aria-selected", "true")
    expect(screen.getByRole("link", { name: "Repositories" })).toHaveAttribute("href", "/repositories")
    expect(screen.queryByRole("link", { name: "Connections" })).not.toBeInTheDocument()

    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Repositories", "Connections"])
    await userEvent.click(screen.getByRole("tab", { name: "Connections" }))
    expect(await screen.findByRole("table", { name: "Connections" })).toBeInTheDocument()
  })

  it("still opens Connections from an old ?tab=installation link", async () => {
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: ["github"] },
      "GET /api/connections/c1/status": { status: "active" },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=installation&connected=github" })

    expect(await screen.findByText("GitHub connected")).toBeInTheDocument()
    expect(await screen.findByRole("tab", { name: "Connections" })).toHaveAttribute("aria-selected", "true")
  })

  it("sends the old /connections path to Connections and keeps the GitHub return toast", async () => {
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: ["github"] },
      "GET /api/connections/c1/status": { status: "active" },
    })
    renderWithProviders(<App />, { route: "/connections?connected=github" })

    expect(await screen.findByText("GitHub connected")).toBeInTheDocument()
    expect(await screen.findByRole("tab", { name: "Connections" })).toHaveAttribute("aria-selected", "true")
  })

  it("toasts the forge that sent the browser back", async () => {
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: ["gitlab"] },
      "GET /api/connections/c1/status": { status: "active" },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=connections&connected=gitlab" })

    expect(await screen.findByText("GitLab connected")).toBeInTheDocument()
  })

  it("explains a cancelled GitLab sign-in", async () => {
    mockApi({ "GET /api/connections": { connections: [], availableApps: ["gitlab"] } })
    renderWithProviders(<App />, { route: "/repositories?tab=connections&error=gitlab_oauth_denied" })

    expect(await screen.findByText("GitLab sign-in was cancelled")).toBeInTheDocument()
  })

  it("shows an empty state without asking the forge for every repository", async () => {
    const available = vi.fn(() => jsonResponse(200, { repos: [] }))
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: ["github"] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": { repos: [] },
      "GET /api/repos/available?connectionId=c1": available,
    })
    renderWithProviders(<App />, { route: "/repositories" })

    expect(await screen.findByText("No repositories added")).toBeInTheDocument()
    expect(screen.getAllByRole("button", { name: "Add repository" })).toHaveLength(1)
    expect(available).not.toHaveBeenCalled()
  })

  it("adds the repositories picked from the forge", async () => {
    const posted: unknown[] = []
    let added = false
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: ["github"] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": () =>
        jsonResponse(200, {
          repos: added
            ? [
                {
                  id: "r1",
                  connectionId: "c1",
                  account: { login: "dev", provider: "gitlab", host: "gitlab.com" },
                  externalId: "9",
                  fullPath: "team/web",
                  defaultBranch: "main",
                  webUrl: "https://gitlab.com/team/web",
                  enabled: true,
                  settings: {},
                },
              ]
            : [],
        }),
      "GET /api/repos/available?connectionId=c1": {
        repos: [
          {
            id: null,
            externalId: "9",
            fullPath: "team/web",
            defaultBranch: "main",
            private: true,
            webUrl: "https://gitlab.com/team/web",
            enabled: false,
            settings: {},
          },
          {
            id: "r2",
            externalId: "10",
            fullPath: "team/api",
            defaultBranch: "main",
            private: false,
            webUrl: "https://gitlab.com/team/api",
            enabled: false,
            settings: {},
          },
        ],
      },
      "POST /api/repos": (init?: RequestInit) => {
        posted.push(JSON.parse(String(init?.body)))
        added = true
        return jsonResponse(201, {
          repo: { id: "r1" },
          webhook: { active: false, error: "Automatic reviews are off: GitLab refused the webhook (403 Forbidden)" },
        })
      },
    })
    renderWithProviders(<App />, { route: "/repositories" })

    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }))
    const dialog = await screen.findByRole("dialog")
    expect(await within(dialog).findByRole("checkbox", { name: /team\/api/ })).toBeDisabled()
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /team\/web/ }))
    await userEvent.click(within(dialog).getByRole("button", { name: "Add 1 repository" }))

    await waitFor(() => expect(posted).toEqual([{ connectionId: "c1", externalId: "9" }]))
    expect(await screen.findByText(/GitLab refused the webhook/)).toBeInTheDocument()
    expect(await screen.findByRole("switch", { name: "Reviews for team/web" })).toBeChecked()
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
  })

  it("toggles an added repository", async () => {
    const patched: unknown[] = []
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: ["github"] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": {
        repos: [
          {
            id: "r1",
            connectionId: "c1",
            account: { login: "dev", provider: "gitlab", host: "gitlab.com" },
            externalId: "9",
            fullPath: "team/web",
            defaultBranch: "main",
            webUrl: "https://gitlab.com/team/web",
            enabled: true,
            settings: {},
          },
        ],
      },
      "PATCH /api/repos/r1": (init?: RequestInit) => {
        patched.push(JSON.parse(String(init?.body)))
        return jsonResponse(200, { repo: { id: "r1" } })
      },
    })
    renderWithProviders(<App />, { route: "/repositories" })

    const row = (await screen.findByRole("switch", { name: "Reviews for team/web" })).closest("tr")!
    expect(within(row).getByText("dev")).toBeInTheDocument()
    // Review config is edited on the Review settings page, not here.
    expect(within(row).queryByRole("button", { name: "Settings" })).not.toBeInTheDocument()
    await userEvent.click(within(row).getByRole("switch"))

    await waitFor(() => expect(patched).toEqual([{ enabled: false }]))
  })

  it("shows a loading skeleton while the account's repositories load", async () => {
    let respond!: (response: Response) => void
    const pending = new Promise<Response>((resolve) => (respond = resolve))
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: [] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": { repos: [] },
      // Typed as a Response, but the fetch mock awaits whatever the handler returns.
      "GET /api/repos/available?connectionId=c1": () => pending as unknown as Response,
    })
    renderWithProviders(<App />, { route: "/repositories" })

    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }))
    const sheet = await screen.findByRole("dialog")
    expect(within(sheet).getByRole("status", { name: "Loading repositories" })).toBeInTheDocument()

    respond(
      jsonResponse(200, {
        repos: [
          {
            id: null,
            externalId: "9",
            fullPath: "team/web",
            defaultBranch: "main",
            private: false,
            webUrl: "https://gitlab.com/team/web",
            enabled: false,
            settings: {},
          },
        ],
      }),
    )
    expect(await within(sheet).findByRole("checkbox", { name: /team\/web/ })).toBeInTheDocument()
    expect(within(sheet).queryByRole("status", { name: "Loading repositories" })).not.toBeInTheDocument()
  })

  it("adds repositories from the account chosen in the sheet", async () => {
    const posted: unknown[] = []
    const workRepo = {
      id: null,
      externalId: "20",
      fullPath: "acme/api",
      defaultBranch: "main",
      private: false,
      webUrl: "https://gitlab.acme.com/acme/api",
      enabled: false,
      settings: {},
    }
    mockApi({
      "GET /api/connections": {
        connections: [gitlabConnection, { ...gitlabConnection, id: "c2", host: "gitlab.acme.com", accountLogin: "work" }],
        availableApps: [],
      },
      "GET /api/repos": { repos: [] },
      "GET /api/repos/available?connectionId=c1": { repos: [] },
      "GET /api/repos/available?connectionId=c2": { repos: [workRepo] },
      "POST /api/repos": (init?: RequestInit) => {
        posted.push(JSON.parse(String(init?.body)))
        return jsonResponse(201, { repo: { id: "r9" } })
      },
    })
    renderWithProviders(<App />, { route: "/repositories" })

    await userEvent.click(await screen.findByRole("button", { name: "Add repository" }))
    const sheet = await screen.findByRole("dialog")
    expect(await within(sheet).findByText("This account can see no repositories.")).toBeInTheDocument()
    await userEvent.click(within(sheet).getByRole("combobox", { name: "Account" }))
    await userEvent.click(screen.getByRole("option", { name: "work (gitlab.acme.com)" }))
    await userEvent.click(await within(sheet).findByRole("checkbox", { name: /acme\/api/ }))
    await userEvent.click(within(sheet).getByRole("button", { name: "Add 1 repository" }))

    await waitFor(() => expect(posted).toEqual([{ connectionId: "c2", externalId: "20" }]))
  })

  it("shows each repository's connection status", async () => {
    mockApi({
      "GET /api/connections": {
        connections: [gitlabConnection, { ...gitlabConnection, id: "c2", accountLogin: "old" }],
        availableApps: [],
      },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/connections/c2/status": { status: "revoked" },
      "GET /api/repos": {
        repos: [
          addedRepo("r1", "team/web"),
          addedRepo("r2", "old/api", { connectionId: "c2", account: { login: "old", provider: "gitlab", host: "gitlab.com" } }),
        ],
      },
    })
    renderWithProviders(<App />, { route: "/repositories" })

    // Only a connection that needs attention gets a badge; healthy ones and
    // ones still being checked say nothing.
    const row = (name: string) => screen.getByRole("row", { name })
    await waitFor(() => expect(within(row("old/api")).getByText("Inactive")).toBeInTheDocument())
    expect(within(row("team/web")).queryByText("Active")).not.toBeInTheDocument()
    expect(screen.queryByText("Checking...")).not.toBeInTheDocument()
  })

  it("says automatic reviews are paused for a connection whose credentials were refused", async () => {
    mockApi({
      "GET /api/connections": {
        connections: [
          gitlabConnection,
          { ...gitlabConnection, id: "c2", accountLogin: "old", credentialsRejectedAt: "2026-10-20T12:00:00.000Z" },
        ],
        availableApps: [],
      },
      "GET /api/connections/c1/status": { status: "active" },
      // Still being checked: the stored flag stands in for the answer.
      "GET /api/connections/c2/status": () => new Promise<Response>(() => undefined),
      "GET /api/repos": {
        repos: [
          addedRepo("r1", "team/web"),
          addedRepo("r2", "old/api", { connectionId: "c2", account: { login: "old", provider: "gitlab", host: "gitlab.com" } }),
        ],
      },
    })
    renderWithProviders(<App />, { route: "/repositories" })

    const alert = await screen.findByRole("alert")
    expect(alert).toHaveTextContent("Automatic reviews are paused")
    expect(alert).toHaveTextContent("old (gitlab.com)")
    expect(alert).not.toHaveTextContent("dev (gitlab.com)")
    // The stored flag shows while the check is still running.
    expect(within(screen.getByRole("row", { name: "old/api" })).getByText("Inactive")).toBeInTheDocument()
  })

  it("drops the paused notice once a live check accepts the credentials", async () => {
    mockApi({
      "GET /api/connections": {
        connections: [{ ...gitlabConnection, credentialsRejectedAt: "2026-10-20T12:00:00.000Z" }],
        availableApps: [],
      },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": { repos: [addedRepo("r1", "team/web")] },
    })
    renderWithProviders(<App />, { route: "/repositories" })

    await screen.findByRole("row", { name: "team/web" })
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument())
    expect(within(screen.getByRole("row", { name: "team/web" })).queryByText("Inactive")).not.toBeInTheDocument()
  })

  describe("sorting", () => {
    const routes = {
      "GET /api/connections": { connections: [gitlabConnection], availableApps: [] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": {
        // The API lists by path; with no column sorted the rows follow the
        // saved position, unplaced ones last.
        repos: [
          addedRepo("r1", "team/api", { position: 1 }),
          addedRepo("r2", "team/docs", { enabled: false }),
          addedRepo("r3", "team/web", { position: 0 }),
        ],
      },
      "GET /api/repos/last-reviews": {
        lastReviews: {
          r1: { id: "j1", number: 7, status: "completed", verdict: "pass", createdAt: "2026-03-10T12:00:00.000Z" },
          r3: { id: "j3", number: 9, status: "completed", verdict: "pass", createdAt: "2026-03-15T12:00:00.000Z" },
        },
      },
    }
    const repoOrder = () =>
      within(screen.getByRole("table", { name: "Repositories" }))
        .getAllByRole("row")
        .slice(1)
        .map((row) => row.getAttribute("aria-label"))

    it("keeps the saved order until a column is sorted, and offers no drag handles", async () => {
      mockApi(routes)
      renderWithProviders(<App />, { route: "/repositories?tab=repositories" })
      await screen.findByRole("row", { name: "team/web" })
      expect(repoOrder()).toEqual(["team/web", "team/api", "team/docs"])
      expect(screen.queryByRole("button", { name: /^Reorder/ })).not.toBeInTheDocument()

      await userEvent.click(screen.getByRole("button", { name: "Repository" }))
      expect(repoOrder()).toEqual(["team/api", "team/docs", "team/web"])
      await userEvent.click(screen.getByRole("button", { name: "Repository" }))
      expect(repoOrder()).toEqual(["team/web", "team/docs", "team/api"])
      // A third click goes back to the saved order.
      await userEvent.click(screen.getByRole("button", { name: "Repository" }))
      expect(repoOrder()).toEqual(["team/web", "team/api", "team/docs"])
    })

    it("sorts by last review and by whether reviews are on", async () => {
      mockApi(routes)
      renderWithProviders(<App />, { route: "/repositories?tab=repositories" })
      await screen.findByRole("link", { name: /^!9/ })

      await userEvent.click(screen.getByRole("button", { name: "Last review" }))
      // Never reviewed sorts as the oldest.
      expect(repoOrder()).toEqual(["team/docs", "team/api", "team/web"])
      await userEvent.click(screen.getByRole("button", { name: "Last review" }))
      expect(repoOrder()).toEqual(["team/web", "team/api", "team/docs"])

      await userEvent.click(screen.getByRole("button", { name: "Reviews" }))
      expect(repoOrder()).toEqual(["team/docs", "team/api", "team/web"])
    })

    it("sorts with a select on phones", async () => {
      setViewportWidth(375)
      mockApi(routes)
      renderWithProviders(<App />, { route: "/repositories?tab=repositories" })
      const items = async () =>
        within(await screen.findByRole("list", { name: "Repositories" }))
          .getAllByRole("listitem")
          .map((item) => item.getAttribute("aria-label"))
      await waitFor(async () => expect(await items()).toEqual(["team/web", "team/api", "team/docs"]))

      await userEvent.click(screen.getByRole("combobox", { name: "Sort by" }))
      await userEvent.click(await screen.findByRole("option", { name: "Repository" }))
      expect(await items()).toEqual(["team/api", "team/docs", "team/web"])
    })
  })

  it("marks a repository with reviews off and links its settings", async () => {
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: [] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": {
        repos: [addedRepo("r1", "team/api", { enabled: false }), addedRepo("r2", "team/web", { settings: { profile: "strict" } })],
      },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=repositories" })

    const off = await screen.findByRole("row", { name: "team/api" })
    expect(within(off).getByText("Reviews off")).toBeInTheDocument()
    expect(within(off).getByRole("link", { name: "Global" })).toHaveAttribute("href", "/configuration?repo=r1")
    const on = screen.getByRole("row", { name: "team/web" })
    expect(within(on).queryByText("Reviews off")).not.toBeInTheDocument()
    expect(within(on).getByRole("link", { name: "Custom" })).toHaveAttribute("href", "/configuration?repo=r2")
  })

  describe("bulk actions", () => {
    const repos = [addedRepo("r1", "team/api", { enabled: false }), addedRepo("r2", "team/web", { enabled: false }), addedRepo("r3", "team/docs")]
    const base = {
      "GET /api/connections": { connections: [gitlabConnection], availableApps: [] },
      "GET /api/connections/c1/status": { status: "active" },
    }

    it("enables the selected repositories in one request", async () => {
      const posted: unknown[] = []
      mockApi({
        ...base,
        "GET /api/repos": { repos },
        "POST /api/repos/bulk": (init?: RequestInit) => {
          posted.push(JSON.parse(String(init?.body)))
          return jsonResponse(200, {
            results: [
              { id: "r1", webhook: { active: true } },
              { id: "r2", webhook: { active: false, error: "GitLab refused the webhook" } },
            ],
          })
        },
      })
      renderWithProviders(<App />, { route: "/repositories?tab=repositories" })

      await userEvent.click(await screen.findByRole("checkbox", { name: "Select team/api" }))
      await userEvent.click(screen.getByRole("checkbox", { name: "Select team/web" }))
      const bar = screen.getByRole("region", { name: "Bulk actions" })
      expect(bar).toHaveTextContent("2 selected")
      await userEvent.click(within(bar).getByRole("button", { name: "Enable reviews" }))

      await waitFor(() => expect(posted).toEqual([{ action: "enable", ids: ["r1", "r2"] }]))
      expect(await screen.findByText("Reviews enabled for 2 repositories")).toBeInTheDocument()
      expect(screen.getByText("team/web: GitLab refused the webhook")).toBeInTheDocument()
      // A finished action clears the selection.
      await waitFor(() => expect(screen.queryByRole("region", { name: "Bulk actions" })).not.toBeInTheDocument())
    })

    it("selects a whole page from the header and confirms before removing", async () => {
      const posted: unknown[] = []
      let removed = false
      mockApi({
        ...base,
        "GET /api/repos": () => jsonResponse(200, { repos: removed ? [] : repos }),
        "POST /api/repos/bulk": (init?: RequestInit) => {
          posted.push(JSON.parse(String(init?.body)))
          removed = true
          return jsonResponse(200, { results: [{ id: "r1" }, { id: "r2" }, { id: "r3" }] })
        },
      })
      renderWithProviders(<App />, { route: "/repositories?tab=repositories" })

      await userEvent.click(await screen.findByRole("checkbox", { name: "Select all repositories on this page" }))
      const bar = screen.getByRole("region", { name: "Bulk actions" })
      expect(bar).toHaveTextContent("3 selected")
      await userEvent.click(within(bar).getByRole("button", { name: "Remove" }))

      const dialog = await screen.findByRole("dialog")
      expect(within(dialog).getByRole("heading", { name: "Remove 3 repositories?" })).toBeInTheDocument()
      expect(posted).toEqual([])
      await userEvent.click(within(dialog).getByRole("button", { name: "Remove 3 repositories" }))

      // In the order shown: never placed, so by path.
      await waitFor(() => expect(posted).toEqual([{ action: "remove", ids: ["r1", "r3", "r2"] }]))
      expect(await screen.findByText("No repositories added")).toBeInTheDocument()
    })
  })

  it("lets members see repositories but not change them", async () => {
    mockApi({
      ...memberRoutes,
      "GET /api/connections": { connections: [gitlabConnection], availableApps: [] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": { repos: [addedRepo("r1", "team/web")] },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=repositories" })

    expect(await screen.findByRole("switch", { name: "Reviews for team/web" })).toBeDisabled()
    expect(screen.queryByRole("button", { name: "Add repository" })).not.toBeInTheDocument()
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Actions for team/web" }))
    expect(await screen.findByRole("menuitem", { name: "Review settings" })).toBeInTheDocument()
    expect(screen.queryByRole("menuitem", { name: "Remove" })).not.toBeInTheDocument()
  })

  it("offers a retry when the repositories cannot be loaded", async () => {
    let failing = true
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: [] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": () =>
        failing ? jsonResponse(500, { message: "Database unavailable" }) : jsonResponse(200, { repos: [addedRepo("r1", "team/web")] }),
    })
    renderWithProviders(<App />, { route: "/repositories?tab=repositories" })

    expect(await screen.findByText("Database unavailable", undefined, { timeout: 5000 })).toBeInTheDocument()
    failing = false
    await userEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(await screen.findByRole("row", { name: "team/web" })).toBeInTheDocument()
  })

  it("shows each repository's last review", async () => {
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: [] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": {
        repos: [addedRepo("r1", "team/api"), addedRepo("r2", "team/web"), addedRepo("r3", "team/docs")],
      },
      // Fetched apart from the list the pickers share; repositories with none are left out.
      "GET /api/repos/last-reviews": {
        lastReviews: {
          r1: { id: "j1", number: 7, status: "completed", verdict: "pass", createdAt: "2026-03-15T12:00:00.000Z" },
          r2: { id: "j2", number: 8, status: "running", verdict: null, createdAt: "2026-03-15T12:00:00.000Z" },
        },
      },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=repositories" })
    const card = async (path: string) => within(await screen.findByRole("row", { name: path }))

    const api = await card("team/api")
    expect(await api.findByRole("link", { name: /^!7/ })).toHaveAttribute("href", "/reviews/j1")
    expect(api.getByText("Pass")).toBeInTheDocument()
    expect((await card("team/web")).getByText("Running")).toBeInTheDocument()
    expect(await (await card("team/docs")).findByText("No reviews yet")).toBeInTheDocument()
  })

  it("only locks the switch of the repository being saved", async () => {
    let finish: (response: Response) => void = () => {}
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: [] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": { repos: [addedRepo("r1", "team/api"), addedRepo("r2", "team/web")] },
      "PATCH /api/repos/r1": () =>
        new Promise<Response>((resolve) => {
          finish = resolve
        }) as unknown as Response,
    })
    renderWithProviders(<App />, { route: "/repositories?tab=repositories" })

    await userEvent.click(await screen.findByRole("switch", { name: "Reviews for team/api" }))

    await waitFor(() => expect(screen.getByRole("switch", { name: "Reviews for team/api" })).toBeDisabled())
    expect(screen.getByRole("switch", { name: "Reviews for team/web" })).toBeEnabled()
    finish(jsonResponse(200, { repo: { id: "r1" } }))
  })

  it("keeps a switch locked while another repository is toggled", async () => {
    const finish: Record<string, (response: Response) => void> = {}
    const hold = (id: string) => () =>
      new Promise<Response>((resolve) => {
        finish[id] = resolve
      }) as unknown as Response
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: [] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": { repos: [addedRepo("r1", "team/api"), addedRepo("r2", "team/web")] },
      "PATCH /api/repos/r1": hold("r1"),
      "PATCH /api/repos/r2": hold("r2"),
    })
    renderWithProviders(<App />, { route: "/repositories?tab=repositories" })

    await userEvent.click(await screen.findByRole("switch", { name: "Reviews for team/api" }))
    await waitFor(() => expect(screen.getByRole("switch", { name: "Reviews for team/api" })).toBeDisabled())
    await userEvent.click(screen.getByRole("switch", { name: "Reviews for team/web" }))

    await waitFor(() => expect(screen.getByRole("switch", { name: "Reviews for team/web" })).toBeDisabled())
    // Still waiting on its own save.
    expect(screen.getByRole("switch", { name: "Reviews for team/api" })).toBeDisabled()
    finish.r1(jsonResponse(200, { repo: { id: "r1" } }))
    await waitFor(() => expect(screen.getByRole("switch", { name: "Reviews for team/api" })).toBeEnabled())
    expect(screen.getByRole("switch", { name: "Reviews for team/web" })).toBeDisabled()
    finish.r2(jsonResponse(200, { repo: { id: "r2" } }))
  })

  it("shows repositories a page at a time", async () => {
    const repos = Array.from({ length: 30 }, (_, index) => addedRepo(`r${index}`, `team/repo-${String(index).padStart(2, "0")}`))
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: [] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": { repos },
    })
    renderWithProviders(<App />, { route: "/repositories?tab=repositories" })
    // The header row, then one row per repository on the page.
    const rows = async () => within(await screen.findByRole("table", { name: "Repositories" })).getAllByRole("row").slice(1)

    expect(await rows()).toHaveLength(10)
    expect(screen.getByText("Showing 1-10 of 30")).toBeInTheDocument()
    await userEvent.click(screen.getByRole("button", { name: "Last page" }))

    expect(await rows()).toHaveLength(10)
    expect(screen.getByText("Showing 21-30 of 30")).toBeInTheDocument()
    expect(screen.getByRole("row", { name: "team/repo-29" })).toBeInTheDocument()

    // A new search starts again from the first page.
    await userEvent.type(screen.getByRole("searchbox", { name: "Search repositories" }), "repo")
    await waitFor(() => expect(screen.getByText("Showing 1-10 of 30")).toBeInTheDocument())
  })

  it("asks for confirmation before removing a repository", async () => {
    let removed = false
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: [] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": () =>
        jsonResponse(200, { repos: removed ? [addedRepo("r2", "team/api")] : [addedRepo("r2", "team/api"), addedRepo("r1", "team/web")] }),
      "DELETE /api/repos/r1": () => {
        removed = true
        return new Response(null, { status: 204 })
      },
    })
    renderWithProviders(<App />, { route: "/repositories" })

    await openRowAction("team/web", "Remove")
    let dialog = await screen.findByRole("dialog")
    expect(within(dialog).getByRole("heading", { name: "Remove team/web?" })).toBeInTheDocument()
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument())
    expect(removed).toBe(false)

    await openRowAction("team/web", "Remove")
    dialog = await screen.findByRole("dialog")
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove repository" }))

    await waitFor(() => expect(screen.queryByRole("link", { name: "team/web" })).not.toBeInTheDocument())
    expect(removed).toBe(true)
    expect(screen.getByRole("link", { name: "team/api" })).toBeInTheDocument()
  })

  it("links a repository to its configuration from the row menu", async () => {
    mockApi({
      "GET /api/connections": { connections: [gitlabConnection], availableApps: [] },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/repos": { repos: [addedRepo("r1", "team/web")] },
    })
    renderWithProviders(<App />, { route: "/repositories" })

    await userEvent.click(await screen.findByRole("button", { name: "Actions for team/web" }))
    expect(await screen.findByRole("menuitem", { name: "Review settings" })).toHaveAttribute(
      "href",
      "/configuration?repo=r1",
    )
  })

  it("searches and filters the repositories table", async () => {
    mockApi({
      "GET /api/connections": {
        connections: [
          gitlabConnection,
          { ...gitlabConnection, id: "c2", accountLogin: "old" },
          { ...gitlabConnection, id: "c3", provider: "github", host: "github.com", kind: "github_app", accountLogin: "acme" },
        ],
        availableApps: [],
      },
      "GET /api/connections/c1/status": { status: "active" },
      "GET /api/connections/c2/status": { status: "revoked" },
      "GET /api/connections/c3/status": { status: "active" },
      "GET /api/repos": {
        repos: [
          addedRepo("r4", "acme/site", { connectionId: "c3", account: { login: "acme", provider: "github", host: "github.com" } }),
          addedRepo("r1", "team/api", { enabled: false }),
          addedRepo("r2", "team/web", { defaultBranch: "develop" }),
          addedRepo("r3", "old/legacy", { connectionId: "c2", account: { login: "old", provider: "gitlab", host: "gitlab.com" } }),
        ],
      },
    })
    renderWithProviders(<App />, { route: "/repositories" })
    const paths = () => screen.getAllByRole("link", { name: /\// }).map((link) => link.textContent)
    await screen.findByRole("link", { name: "old/legacy" })

    const search = screen.getByRole("searchbox", { name: "Search repositories" })
    await userEvent.type(search, "develop")
    expect(paths()).toEqual(["team/web"])
    await userEvent.type(search, "-nothing")
    expect(screen.getByText("No repositories match your filters.")).toBeInTheDocument()
    await userEvent.clear(search)
    // Never reordered, so by path.
    expect(paths()).toEqual(["acme/site", "old/legacy", "team/api", "team/web"])

    await chooseFilter("Forge", "GitHub App")
    expect(paths()).toEqual(["acme/site"])
    await clearFilters()

    await chooseFilter("Reviews", "Enabled")
    expect(paths()).toEqual(["acme/site", "old/legacy", "team/web"])
    await userEvent.click(screen.getByRole("combobox", { name: "Account" }))
    await userEvent.click(screen.getByRole("option", { name: "dev (gitlab.com)" }))
    expect(paths()).toEqual(["team/web"])
    await clearFilters()
    expect(paths()).toEqual(["acme/site", "old/legacy", "team/api", "team/web"])

    await waitFor(() => expect(screen.getAllByText("Inactive")).toHaveLength(1))
    await chooseFilter("Connection status", "Inactive")
    expect(paths()).toEqual(["old/legacy"])
    // Every keystroke and filter click re-renders the grid; on CI runners that
    // has crept past the 5s default.
  }, 15_000)
})
