import {
  getPreferenceValues,
  Clipboard,
  List,
  showToast,
  Toast,
  Action,
  ActionPanel,
  closeMainWindow
} from "@vicinae/api"
import { readFileSync } from "node:fs"
import { useEffect, useState } from "react"
import { Preferences, Vault } from "./lib/types"
import parseAccountsData from "./lib/parser"

type Account = Vault[string][number]
type Value = Account[string]

interface Entry {
  id: string
  provider: string
  title: string
  keywords: string[]
  account: Account
}

interface Row {
  id: string
  title: string
  content: string
  concealed: boolean
  index?: string
}

// First match becomes the list title
const TITLE_KEYS = ["email", "user", "auth", "phone"]

// Values safe to show on screen; everything else is hidden and concealed
const PUBLIC_KEYS = new Set([...TITLE_KEYS, "note", "notes"])

const LABELS = new Map([
  ["email", "Email address"],
  ["user", "Username"],
  ["phone", "Phone number"],
  ["auth", "Sign-in method"],
  ["pass", "Account password"],
  ["pin", "Security PIN code"],
  ["api", "API access token"],
  ["apis", "API credentials"],
  ["note", "Personal note"],
  ["notes", "Personal notes"],
  ["item", "Saved detail"],
])

function firstString(value: Value): string | undefined {
  if (typeof value === "string") return value || undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstString(item)
      if (found) return found
    }
    return undefined
  }
  for (const key in value) {
    const found = firstString(value[key]!)
    if (found) return found
  }
  return undefined
}

function findKey(value: Value, name: string): string | undefined {
  if (typeof value === "string") return undefined
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findKey(item, name)
      if (found) return found
    }
    return undefined
  }
  for (const key in value) {
    const child = value[key]!
    if (key === name) {
      const found = firstString(child)
      if (found) return found
    }
    const found = findKey(child, name)
    if (found) return found
  }
  return undefined
}

function toEntry(provider: string, account: Account, index: number): Entry {
  let title = ""
  const keywords = [provider]

  for (const key of TITLE_KEYS) {
    const value = findKey(account, key)
    if (value) {
      title ||= value
      keywords.push(value)
    }
  }

  return {
    id: `${provider}:${index}`,
    provider,
    title: title || `${provider} #${index + 1}`,
    keywords,
    account,
  }
}

function loadEntries(): { entries: Entry[]; error?: string } {
  try {
    const { accountsFile } = getPreferenceValues<Preferences>()
    const vault = parseAccountsData(readFileSync(accountsFile, "utf8"))
    const entries: Entry[] = []

    for (const provider in vault) {
      const accounts = vault[provider]!
      for (let i = 0; i < accounts.length; i++) {
        entries.push(toEntry(provider, accounts[i]!, i))
      }
    }
    return { entries }
  } catch (err) {
    return { entries: [], error: err instanceof Error ? err.message : String(err) }
  }
}

// Flattens any depth of strings, arrays and blocks into copyable rows
function toRows(account: Account): Row[] {
  const rows: Row[] = []

  function walk(value: Value, root: string, path: string[], indexes: number[]) {
    if (typeof value === "string") {
      const label = LABELS.get(root) ?? root
      const name = [label, ...path].join(" ⟶ ")
      const isPublic = PUBLIC_KEYS.has(root)
      rows.push({
        id: String(rows.length),
        title: isPublic ? `${name}: ${value.replace(/\n/g, " ")}` : name,
        content: value,
        concealed: !isPublic,
        index: indexes.length ? indexes.join(".") : undefined,
      })
    } else if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        // number the rows only when hidden values would look identical
        const next = PUBLIC_KEYS.has(root) ? indexes : [...indexes, i + 1]
        walk(value[i]!, root, path, next)
      }
    } else {
      for (const key in value) {
        const nextRoot = LABELS.has(key) || PUBLIC_KEYS.has(key) ? key : root
        walk(
          value[key]!,
          nextRoot,
          key === "_items" || nextRoot !== root ? path : [...path, key],
          indexes,
        )
      }
    }
  }

  for (const key in account) {
    // a "_items" key holds the plain lines of an account
    walk(account[key]!, key === "_items" ? "item" : key, [], [])
  }
  return rows
}

// Rendered only when opened, so the main list never pays for it
function AccountDetail({ account }: { account: Account }) {
  const [rows] = useState(() => toRows(account))

  const copyRow = async (row: Row, keepOpen: boolean) => {
    await Clipboard.copy(
      row.content,
      row.concealed ? { concealed: true } : undefined,
    )
    if (keepOpen) {
      await showToast({
        style: Toast.Style.Success,
        title: "Credentials copied successfully",
      })
    } else {
      await closeMainWindow()
    }
  }

  return (
    <List searchBarPlaceholder="Search fields...">
      {rows.map((row) => (
        <List.Item
          key={row.id}
          title={row.title}
          accessories={row.index ? [{ tag: `#${row.index}` }] : []}
          actions={
            <ActionPanel>
              <Action
                title="Copy and close"
                onAction={() => copyRow(row, false)}
              />
              <Action
                title="Copy (keep open)"
                shortcut={{ modifiers: ["cmd"], key: "return" }}
                onAction={() => copyRow(row, true)}
              />
            </ActionPanel>
          }
        />
      ))}
    </List>
  )
}

export default function Command() {
  // Reads and parses once, before the first render
  const [{ entries, error }] = useState(loadEntries)

  useEffect(() => {
    if (error) {
      showToast({
        style: Toast.Style.Failure,
        title: "Failed to load accounts file",
        message: error,
      })
    }
  }, [error])

  return (
    <List searchBarPlaceholder="Search accounts...">
      {entries.map((entry) => (
        <List.Item
          key={entry.id}
          title={entry.title}
          subtitle={entry.provider}
          keywords={entry.keywords}
          actions={
            <ActionPanel>
              <Action.Push
                title="Show Details"
                target={<AccountDetail account={entry.account} />}
              />
            </ActionPanel>
          }
        />
      ))}
    </List>
  )
}

