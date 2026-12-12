import {
  Action,
  ActionPanel,
  Alert,
  closeMainWindow,
  confirmAlert,
  Icon,
  getPreferenceValues,
  List,
  showToast,
  Toast,
} from "@vicinae/api";
import { existsSync, statSync } from "node:fs";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { memo, useDeferredValue, useEffect, useMemo, useState } from "react";
import { runCmdDetached } from "../../lib/cmdAction";
import { buildIndex, search } from "./lib/search";
import { Preferences, Entry } from "./lib/types";

const MAX_RESULTS = 100;

// Keep the first ceil(max/2) and last floor(max/2) items.
function headTail<T>(items: T[], max: number): T[] {
  if (items.length <= max) return items;
  const head = Math.ceil(max / 2);
  const tail = max - head;
  return [...items.slice(0, head), ...items.slice(items.length - tail)];
}

/* ---------- parsing ---------- */

// Single pass, no intermediate line array, no object resets.
function parseObjectFile(content: string): Entry[] {
  const records: Entry[] = [];
  let id = "";
  let name = "";
  let image = "";
  let tags: string[] = [];

  const flush = () => {
    if (id || name || image || tags.length > 0) {
      records.push({ id, name, image, tags });
    }
    id = name = image = "";
    tags = [];
  };

  const len = content.length;
  let pos = 0;
  while (pos <= len) {
    let end = content.indexOf("\n", pos);
    if (end === -1) end = len;
    const line = content.slice(pos, end).trim();
    pos = end + 1;

    if (line === "") {
      flush();
      continue;
    }

    const colon = line.indexOf(":");
    if (colon === -1) continue;

    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();

    switch (key) {
      case "id": id = value; break;
      case "name": name = value; break;
      case "image": image = value; break;
      case "tags": {
        tags = [];
        for (const t of value.split(",")) {
          const tag = t.trim();
          if (tag) tags.push(tag);
        }
        break;
      }
    }
  }
  flush();
  return records;
}

// Re-parse only when the file's mtime changes.
let cache: { path: string; mtimeMs: number; records: Entry[] } | null = null;

async function loadRecords(path: string): Promise<Entry[]> {
  const { mtimeMs } = await stat(path);
  if (cache && cache.path === path && cache.mtimeMs === mtimeMs) {
    return cache.records;
  }
  const records = parseObjectFile(await readFile(path, "utf8"));
  cache = { path, mtimeMs, records };
  return records;
}

// Remove the block (blank-line separated) whose `id:` matches, leaving every
// other line of the file untouched. Returns null if no block matched.
function removeEntryFromContent(content: string, targetId: string): string | null {
  const lines = content.split("\n");
  let blockStart = 0;
  for (let i = 0; i <= lines.length; i++) {
    if (i < lines.length && lines[i].trim() !== "") continue;
    // block is lines[blockStart, i)
    for (let j = blockStart; j < i; j++) {
      const line = lines[j].trim();
      const colon = line.indexOf(":");
      if (
        colon !== -1 &&
        line.slice(0, colon).trim() === "id" &&
        line.slice(colon + 1).trim() === targetId
      ) {
        // drop the block plus ALL blank lines that follow it
        let removeEnd = i;
        while (removeEnd < lines.length && lines[removeEnd].trim() === "") {
          removeEnd++;
        }
        // last block in the file: drop the blank lines before it instead,
        // but keep a single trailing newline
        let removeStart = blockStart;
        if (removeEnd >= lines.length) {
          while (removeStart > 0 && lines[removeStart - 1].trim() === "") {
            removeStart--;
          }
          lines.splice(removeStart, removeEnd - removeStart, "");
        } else {
          lines.splice(removeStart, removeEnd - removeStart);
        }
        return lines.join("\n");
      }
    }
    blockStart = i + 1;
  }
  return null;
}

async function deleteEntry(path: string, id: string): Promise<boolean> {
  const content = await readFile(path, "utf8");
  const updated = removeEntryFromContent(content, id);
  if (updated === null) return false;
  const tmp = `${path}.tmp`;
  await writeFile(tmp, updated, "utf8");
  await rename(tmp, path); // atomic replace
  cache = null; // force re-parse next load
  return true;
}

/* ---------- detail (only rendered for the selected item) ---------- */

const ItemDetail = memo(function ItemDetail({
  item,
  cacheDir,
  hasCacheDir,
}: {
  item: Entry;
  cacheDir: string;
  hasCacheDir: boolean;
}) {
  return (
    <List.Item.Detail
      markdown={
        hasCacheDir && item.image !== ""
          ? `![${item.name}](${cacheDir}/${item.id}.webp)`
          : item.name
      }
      metadata={
        <List.Item.Detail.Metadata>
          <List.Item.Detail.Metadata.TagList title="Tags">
            {item.tags.map((tag) => (
              <List.Item.Detail.Metadata.TagList.Item key={tag} text={tag} />
            ))}
          </List.Item.Detail.Metadata.TagList>
        </List.Item.Detail.Metadata>
      }
    />
  );
});

/* ---------- command ---------- */

export default function Command() {
  const { objectFile, cacheDir, fetcherScript } =
    getPreferenceValues<Preferences>();

  const [records, setRecords] = useState<Entry[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [arg, setArg] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // keep typing responsive; search runs at lower priority
  const deferredArg = useDeferredValue(arg);

  // filesystem check once, not per item per render
  const hasCacheDir = useMemo(
    () => existsSync(cacheDir) && statSync(cacheDir).isDirectory(),
    [cacheDir],
  );

  const index = useMemo(() => buildIndex(records), [records]);
  const results = useMemo(
    () => headTail(search(index, deferredArg), MAX_RESULTS),
      [index, deferredArg],
  );

  useEffect(() => {
    let cancelled = false;
    loadRecords(objectFile)
      .then((parsed) => !cancelled && setRecords(parsed))
      .catch((error) => {
        if (cancelled) return;
        showToast({
          style: Toast.Style.Failure,
          title: "Failed to load object file",
          message: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => !cancelled && setIsLoading(false));
    return () => {
      cancelled = true;
    };
  }, [objectFile]);

  const handleDelete = async (item: Entry) => {
    const confirmed = await confirmAlert({
      title: `Delete ${item.id}?`,
      message: item.name || undefined,
      primaryAction: {
        title: "Delete",
        style: Alert.ActionStyle.Destructive,
      },
    });
    if (!confirmed) return;
    try {
      const removed = await deleteEntry(objectFile, item.id);
      if (!removed) {
        await showToast({
          style: Toast.Style.Failure,
          title: "Entry not found in object file",
        });
        return;
      }
      setRecords((prev) => prev.filter((r) => r.id !== item.id));
      await showToast({ style: Toast.Style.Success, title: `Deleted ${item.id}` });
    } catch (error) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Failed to delete entry",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <List
      isLoading={isLoading}
      isShowingDetail
      searchBarPlaceholder="Search entry..."
      onSearchTextChange={setArg}
      onSelectionChange={setSelectedId}
    >
      <List.EmptyView
        key="addNew"
        title="Add a new entry"
        actions={
          <ActionPanel>
            <Action
              title="add a new entry"
              onAction={async () => {
                await closeMainWindow();
                if (existsSync(fetcherScript)) {
                  runCmdDetached(["nu", fetcherScript, arg]);
                } else {
                  await showToast({
                    style: Toast.Style.Failure,
                    title: "Could not find Fetcher script",
                  });
                }
              }}
            />
          </ActionPanel>
        }
      />
      {results.map((item) => {
        const url = `https://nhentai.net/g/${item.id}/`;
        return (
          <List.Item
            key={item.id}
            id={item.id}
            title={item.id}
            actions={
              <ActionPanel>
                <Action
                  title="Open in browser"
                  onAction={() => {
                    closeMainWindow();
                    runCmdDetached(["glide-bin", "--private-window", url]);
                  }}
                />
                <Action.CopyToClipboard title="Copy URL" content={url} />
                <Action.CopyToClipboard title="Copy Code" content={item.id} />
                <Action
                  title="Delete entry"
                  icon={Icon.Trash}
                  style={Action.Style.Destructive}
                  shortcut={{ modifiers: ["ctrl"], key: "x" }}
                  onAction={() => handleDelete(item)}
                />
              </ActionPanel>
            }
            detail={
              item.id === selectedId ? (
                <ItemDetail
                  item={item}
                  cacheDir={cacheDir}
                  hasCacheDir={hasCacheDir}
                />
              ) : undefined
            }
          />
        );
      })}
    </List>
  );
}
