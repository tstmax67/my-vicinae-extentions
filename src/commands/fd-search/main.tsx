import {
  List,
  ActionPanel,
  Action,
  Icon,
  showToast,
  Toast,
  environment,
  getPreferenceValues,
  LaunchType,
} from "@vicinae/api";
import { useState, useEffect, useMemo, useRef } from "react";
import { spawn } from "child_process";
import fs from "fs";
import { createReadStream, createWriteStream } from "fs";
import { promisify } from "util";
import { exec, execFile } from "child_process";
import { once } from "events";
import { createHash } from "crypto";
import readline from "readline";
import path from "path";
import os from "os";
import { pathToFileURL } from "url";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

type Result = {
  path: string;
  isDirectory: boolean;
  size?: number;
  mtimeMs?: number;
  extension?: string;
};

type Preferences = {
  reindexAfterMinutes?: string;
  maxResults?: string;
  configFile?: string;
  showFilesFirst?: boolean;
  animatedVideoPreview?: boolean;
  gifWidth?: string;
  gifFrameRate?: string;
};

type PathSettings = {
  hidden: boolean;
  exclude: string[];
  watcher: string[];
};

type IndexPathConfig = PathSettings & {
  path: string;
};

type LoadedConfig = {
  configFile: string;
  global: PathSettings;
  entries: IndexPathConfig[];
  error: string | null;
  createdDefault: boolean;
  hash: string;
};

type IndexSource = {
  path: string;
  mtimeMs: number;
};

type LockData = {
  pid: number;
  startedAt: number;
};

type IndexEntry = {
  path: string;
  isDirectory: boolean;
  size: number;
  mtimeMs: number;
  extension: string;
};

type IndexMetadata = {
  entryCount: number;
  updatedAt: number;
  configHash?: string;
};

type WatcherSnapshotData = {
  signature: string;
  updatedAt: number;
};

type ScoredResult = {
  path: string;
  score: number;
  entry: IndexEntry;
};

type CachedIndexEntry = IndexEntry & {
  pathLower: string;
  leafName: string;
  leafNameLower: string;
  normalizedPath: string;
  normalizedLeafName: string;
  normalizedTokens: string[];
};

type CachedIndexData = {
  entries: CachedIndexEntry[];
  prefixIndex: Map<string, number[]>;
};

type IndexStatus = "idle" | "building" | "refreshing";

type PreviewKind = "code" | "pdf" | "video";

type FilePreview = {
  path: string;
  codeText?: string;
  language?: string;
  truncated?: boolean;
  imagePath?: string;
  gifPath?: string;
  note?: string;
};

type SelectedItemDetails = {
  path: string;
  createdAt: string;
  modifiedAt: string;
  size?: number;
  folderContents?: string;
};

const ACTIVE_INDEX_FILE = path.join(environment.supportPath, "fd_vicinae_index.txt");
const TEMP_INDEX_FILE = `${ACTIVE_INDEX_FILE}.tmp`;
const LOCK_FILE = path.join(environment.supportPath, "fd_vicinae_index.lock");
const INDEX_METADATA_FILE = path.join(environment.supportPath, "fd_vicinae_index_meta.json");
const WATCHER_SNAPSHOT_FILE = path.join(environment.supportPath, "fd_vicinae_watch_snapshot.json");
const LEGACY_SUPPORT_INDEX_FILE = path.join(environment.supportPath, "fd_vicinae_index.txt.zst");
const LEGACY_SUPPORT_TEMP_FILE = `${LEGACY_SUPPORT_INDEX_FILE}.tmp`;
const LEGACY_SYSTEM_INDEX_FILE = "/tmp/fd_vicinae_index.txt";
const LEGACY_SYSTEM_TEMP_FILE = "/tmp/fd_vicinae_index.txt.tmp";

const DEFAULT_EXCLUDE_PATTERNS = [".git", "node_modules", "dist", "build", ".cache", ".venv", "venv", "__pycache__"];
const DEFAULT_MAX_RESULTS = 25;
const MIN_MAX_RESULTS = 10;
const MAX_MAX_RESULTS = 100;
const DEFAULT_REINDEX_AFTER_MINUTES = 5;
const MIN_REINDEX_AFTER_MINUTES = 0.5;
const MAX_REINDEX_AFTER_MINUTES = 20;
const INDEX_REFRESH_POLL_MS = 3000;
const CACHE_LOAD_YIELD_EVERY = 2000;
const SEARCH_CHUNK_SIZE = 1500;
const PARTIAL_RESULT_UPDATE_EVERY = 3000;
const FOLDER_PREVIEW_LIMIT = 100;
const PREVIEW_DEBOUNCE_MS = 150;
const PREVIEW_CACHE_DIR = path.join(environment.supportPath, "previews");
const MAX_PREVIEW_CACHE_BYTES = 100 * 1024 * 1024;
const MAX_PREVIEW_CACHE_FILES = 500;
const CODE_PREVIEW_BYTES = 8192;
const CODE_PREVIEW_LINES = 60;
const CODE_PREVIEW_LINE_LENGTH = 200;
const VIDEO_EXTENSIONS = [".mp4", ".mkv", ".webm", ".mov", ".avi", ".flv", ".m4v"];
const IMAGE_EXTENSIONS = [".jpg", ".jpeg", ".png", ".gif", ".svg", ".webp", ".bmp", ".ico"];
// Files that commonly hold secrets are never previewed as text.
const SENSITIVE_FILE_NAMES = [".netrc", ".npmrc", ".pgpass", "credentials", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"];
const SENSITIVE_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".kdbx", ".gpg"];
const CODE_LANGUAGES: Record<string, string> = {
  ".js": "javascript",
  ".jsx": "jsx",
  ".ts": "typescript",
  ".tsx": "tsx",
  ".py": "python",
  ".java": "java",
  ".kt": "kotlin",
  ".swift": "swift",
  ".cs": "csharp",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".hpp": "cpp",
  ".go": "go",
  ".rs": "rust",
  ".rb": "ruby",
  ".php": "php",
  ".lua": "lua",
  ".sql": "sql",
  ".sh": "bash",
  ".nu": "nu",
  ".fish": "fish",
  ".ps1": "powershell",
  ".bat": "batch",
  ".zig": "zig",
  ".dart": "dart",
  ".ex": "elixir",
  ".exs": "elixir",
  ".hs": "haskell",
  ".scala": "scala",
  ".r": "r",
  ".pl": "perl",
  ".tex": "latex",
  ".cfg": "ini",
  ".gradle": "groovy",
  ".cmake": "cmake",
  ".nix": "nix",
  ".csv": "",
  ".bash": "bash",
  ".zsh": "bash",
  ".html": "html",
  ".css": "css",
  ".scss": "scss",
  ".vue": "vue",
  ".svelte": "svelte",
  ".json": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".xml": "xml",
  ".ini": "ini",
  ".md": "markdown",
  ".txt": "",
  ".log": "",
  ".conf": "",
};

function formatFileSize(bytes: number): string {
  if (bytes === 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function ensureSupportDirectory() {
  fs.mkdirSync(environment.supportPath, { recursive: true });
}

function expandHomePath(value: string): string {
  const trimmed = value.trim();

  if (trimmed === "~") {
    return os.homedir();
  }

  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }

  return trimmed;
}

function normalizeConfiguredPath(value: string): string {
  const expanded = expandHomePath(value);
  return expanded ? stripTrailingSeparators(expanded) : "";
}

function safeUnlink(filePath: string) {
  try {
    // force: true ignores missing files without throwing (this runs on every index poll).
    fs.rmSync(filePath, { force: true });
  } catch {
  }
}

function readIndexMetadata(): IndexMetadata | null {
  try {
    if (!fs.existsSync(INDEX_METADATA_FILE)) {
      return null;
    }

    const content = fs.readFileSync(INDEX_METADATA_FILE, "utf8");
    const parsed = JSON.parse(content) as Partial<IndexMetadata>;

    if (typeof parsed.entryCount !== "number" || typeof parsed.updatedAt !== "number") {
      return null;
    }

    return {
      entryCount: parsed.entryCount,
      updatedAt: parsed.updatedAt,
      configHash: typeof parsed.configHash === "string" ? parsed.configHash : undefined,
    };
  } catch {
    return null;
  }
}

function writeIndexMetadata(entryCount: number, configHash: string) {
  ensureSupportDirectory();
  fs.writeFileSync(
    INDEX_METADATA_FILE,
    JSON.stringify({
      entryCount,
      updatedAt: Date.now(),
      configHash,
    }),
    "utf8",
  );
}

function getReindexIntervalMs(rawValue?: string): number {
  const parsedValue = Number(rawValue);
  const minutes = Number.isFinite(parsedValue)
    ? Math.min(MAX_REINDEX_AFTER_MINUTES, Math.max(MIN_REINDEX_AFTER_MINUTES, parsedValue))
    : DEFAULT_REINDEX_AFTER_MINUTES;

  return minutes * 60 * 1000;
}

const DEFAULT_GIF_WIDTH = 320;
const MIN_GIF_WIDTH = 120;
const MAX_GIF_WIDTH = 960;
const DEFAULT_GIF_FPS = 10;
const MIN_GIF_FPS = 1;
const MAX_GIF_FPS = 30;

function getGifWidth(rawValue?: string): number {
  const parsedValue = Number(rawValue);
  if (!rawValue?.trim() || !Number.isFinite(parsedValue)) {
    return DEFAULT_GIF_WIDTH;
  }

  return Math.min(MAX_GIF_WIDTH, Math.max(MIN_GIF_WIDTH, Math.trunc(parsedValue)));
}

function getGifFrameRate(rawValue?: string): number {
  const parsedValue = Number(rawValue);
  if (!rawValue?.trim() || !Number.isFinite(parsedValue)) {
    return DEFAULT_GIF_FPS;
  }

  return Math.min(MAX_GIF_FPS, Math.max(MIN_GIF_FPS, Math.trunc(parsedValue)));
}

function getMaxResults(rawValue?: string): number {
  const parsedValue = Number(rawValue);
  if (!Number.isFinite(parsedValue)) {
    return DEFAULT_MAX_RESULTS;
  }

  return Math.min(MAX_MAX_RESULTS, Math.max(MIN_MAX_RESULTS, Math.trunc(parsedValue)));
}

function parseSemicolonSeparatedList(rawValue: string | undefined, defaults: string[] = []): string[] {
  const source = rawValue?.trim() ? rawValue : defaults.join(";");

  return Array.from(
    new Set(
      source
        .split(";")
        .map((value) => stripTrailingSeparators(value.trim()))
        .filter(Boolean),
    ),
  );
}

function readStringList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) {
    return Array.from(
      new Set(
        value
          .filter((item): item is string => typeof item === "string")
          .map((item) => stripTrailingSeparators(item.trim()))
          .filter(Boolean),
      ),
    );
  }

  if (typeof value === "string") {
    return parseSemicolonSeparatedList(value);
  }

  return undefined;
}

function readBoolean(value: unknown): boolean | undefined {
  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }

  return undefined;
}

function buildDefaultConfigContent(): string {
  const content = [{ global: true, hidden: false, exclude: DEFAULT_EXCLUDE_PATTERNS, watcher: [] }];
  return `${JSON.stringify(content, null, 2)}\n`;
}

function loadIndexConfig(rawConfigFile?: string): LoadedConfig {
  const trimmedConfigFile = rawConfigFile?.trim() ?? "";
  const configFile = trimmedConfigFile ? path.resolve(expandHomePath(trimmedConfigFile)) : "";
  const builtInSettings: PathSettings = { hidden: false, exclude: DEFAULT_EXCLUDE_PATTERNS, watcher: [] };

  const finish = (
    global: PathSettings,
    entries: IndexPathConfig[],
    error: string | null,
    createdDefault = false,
  ): LoadedConfig => ({
    configFile,
    global,
    entries,
    error,
    createdDefault,
    hash: createHash("sha256").update(JSON.stringify({ global, entries })).digest("hex"),
  });

  if (!configFile) {
    return finish(builtInSettings, [], "No config file set. Set the 'Config File' preference to a JSON file.");
  }

  let createdDefault = false;
  if (!fs.existsSync(configFile)) {
    try {
      fs.mkdirSync(path.dirname(configFile), { recursive: true });
      fs.writeFileSync(configFile, buildDefaultConfigContent(), { encoding: "utf8", flag: "wx" });
      createdDefault = true;
    } catch (error) {
      return finish(
        builtInSettings,
        [],
        `Config file ${configFile} does not exist and could not be created: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(configFile, "utf8"));
  } catch (error) {
    return finish(
      builtInSettings,
      [],
      `Cannot read config file ${configFile}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!Array.isArray(parsed)) {
    return finish(builtInSettings, [], `Config file ${configFile} must contain a JSON array of objects`);
  }

  const objects = parsed.filter(
    (item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !Array.isArray(item),
  );

  if (objects.length !== parsed.length) {
    return finish(builtInSettings, [], `Every item in ${configFile} must be a JSON object`);
  }

  // The global object is the first one with "global": true (or with no "path" at all).
  const globalObject = objects.find((item) => item.global === true || item.path === undefined);
  const global: PathSettings = {
    hidden: readBoolean(globalObject?.hidden) ?? builtInSettings.hidden,
    exclude: readStringList(globalObject?.exclude) ?? builtInSettings.exclude,
    watcher: (readStringList(globalObject?.watcher) ?? builtInSettings.watcher)
      .map(normalizeConfiguredPath)
      .filter(Boolean),
  };

  const entries: IndexPathConfig[] = [];
  const seenPaths = new Set<string>();

  // Any invalid index path makes the whole config invalid, so indexing never starts on a partial setup.
  for (const item of objects) {
    if (item === globalObject) {
      continue;
    }

    const indexedPath = typeof item.path === "string" ? normalizeConfiguredPath(item.path) : "";
    if (!indexedPath) {
      return finish(global, [], `Invalid index path ${JSON.stringify(item.path)} in ${configFile}`);
    }

    if (seenPaths.has(indexedPath)) {
      continue;
    }

    if (!fs.existsSync(indexedPath)) {
      return finish(global, [], `Index path does not exist: ${indexedPath}`);
    }

    seenPaths.add(indexedPath);

    const ownWatchers = readStringList(item.watcher)?.map(normalizeConfiguredPath).filter(Boolean);

    entries.push({
      path: indexedPath,
      hidden: readBoolean(item.hidden) ?? global.hidden,
      exclude: readStringList(item.exclude) ?? global.exclude,
      watcher: ownWatchers ?? global.watcher,
    });
  }

  return finish(global, entries, null, createdDefault);
}

function isHiddenAllowedFor(config: LoadedConfig, targetPath: string): boolean {
  let best: IndexPathConfig | null = null;

  for (const entry of config.entries) {
    if (isPathWithinScope(targetPath, entry.path) && (!best || entry.path.length > best.path.length)) {
      best = entry;
    }
  }

  return best ? best.hidden : config.global.hidden;
}

function sortDirents(items: fs.Dirent[], filesFirst: boolean, isDirectory: (item: fs.Dirent) => boolean): fs.Dirent[] {
  const byName = (left: fs.Dirent, right: fs.Dirent) =>
    left.name.localeCompare(right.name, undefined, { sensitivity: "base", numeric: true });

  if (!filesFirst) {
    return [...items].sort(byName);
  }

  return [...items].sort((left, right) => {
    const leftIsDirectory = isDirectory(left);
    const rightIsDirectory = isDirectory(right);
    if (leftIsDirectory !== rightIsDirectory) {
      return leftIsDirectory ? 1 : -1;
    }
    return byName(left, right);
  });
}

function buildFolderContentsMarkdown(dirPath: string, filesFirst: boolean, includeHidden: boolean): string {
  try {
    const normalizedDir = stripTrailingSeparators(dirPath);
    const dirents = fs
      .readdirSync(normalizedDir, { withFileTypes: true })
      .filter((dirent) => includeHidden || !dirent.name.startsWith("."));

    const directoryNames = new Set<string>();
    for (const dirent of dirents) {
      let isDirectory = dirent.isDirectory();
      if (!isDirectory && dirent.isSymbolicLink()) {
        try {
          isDirectory = fs.statSync(path.join(normalizedDir, dirent.name)).isDirectory();
        } catch {
        }
      }
      if (isDirectory) {
        directoryNames.add(dirent.name);
      }
    }

    if (dirents.length === 0) {
      return "";
    }

    const sorted = sortDirents(dirents, filesFirst, (dirent) => directoryNames.has(dirent.name));
    const lines = sorted.slice(0, FOLDER_PREVIEW_LIMIT).map((dirent) => {
      const isDirectory = directoryNames.has(dirent.name);
      const label = `${dirent.name.replace(/`/g, "'")}${isDirectory ? "/" : ""}`;
      return `- ${isDirectory ? "📁" : "📄"} \`${label}\``;
    });

    if (sorted.length > FOLDER_PREVIEW_LIMIT) {
      lines.push(`- _…and ${sorted.length - FOLDER_PREVIEW_LIMIT} more_`);
    }

    return lines.join("\n");
  } catch {
    return "";
  }
}

function toDisplayList(values: string[]): string {
  return values.length > 0 ? values.join(", ") : "(none)";
}

function isSensitiveFile(filePath: string, extension: string): boolean {
  const name = path.basename(filePath).toLowerCase();
  return name.startsWith(".env") || SENSITIVE_FILE_NAMES.includes(name) || SENSITIVE_EXTENSIONS.includes(extension);
}

function getPreviewKind(filePath: string): PreviewKind | null {
  const extension = path.extname(filePath).toLowerCase();

  if (extension === ".pdf") {
    return "pdf";
  }

  if (VIDEO_EXTENSIONS.includes(extension)) {
    return "video";
  }

  if (IMAGE_EXTENSIONS.includes(extension) || isSensitiveFile(filePath, extension)) {
    return null;
  }

  // Everything else is tried as text; readCodePreview() rejects binary content.
  return "code";
}

function readCodePreview(filePath: string, fileSize: number): { text: string; truncated: boolean } | null {
  let fd: number | null = null;

  try {
    fd = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(Math.min(CODE_PREVIEW_BYTES, Math.max(fileSize, 0)));
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const slice = buffer.subarray(0, bytesRead);

    if (slice.includes(0)) {
      return null;
    }

    let text = slice.toString("utf8");
    const replacementCount = text.split("\uFFFD").length - 1;
    if (replacementCount > 0 && replacementCount / Math.max(text.length, 1) > 0.02) {
      return null;
    }

    let truncated = fileSize > bytesRead;

    if (truncated) {
      const lastNewline = text.lastIndexOf("\n");
      if (lastNewline > 0) {
        text = text.slice(0, lastNewline);
      }
    }

    let lines = text.split(/\r?\n/);
    if (lines.length > CODE_PREVIEW_LINES) {
      lines = lines.slice(0, CODE_PREVIEW_LINES);
      truncated = true;
    }

    text = lines
      .map((line) => (line.length > CODE_PREVIEW_LINE_LENGTH ? `${line.slice(0, CODE_PREVIEW_LINE_LENGTH)}…` : line))
      .join("\n");

    return text.trim() ? { text, truncated } : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
      }
    }
  }
}

function buildCodePreviewMarkdown(text: string, language: string, truncated: boolean): string {
  const longestRun = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longestRun + 1));
  return `${fence}${language}\n${text}\n${fence}${truncated ? "\n\n_…preview truncated_" : ""}`;
}

function buildPreviewMarkdown(preview: FilePreview): string {
  if (preview.codeText !== undefined) {
    return buildCodePreviewMarkdown(preview.codeText, preview.language ?? "", Boolean(preview.truncated));
  }

  const image = preview.gifPath ?? preview.imagePath;
  if (image) {
    return `![Preview](${pathToFileURL(image).href})`;
  }

  return preview.note ? `_${preview.note}_` : "";
}

const toolCache = new Map<string, string | null>();

async function findTool(name: string): Promise<string | null> {
  if (toolCache.has(name)) {
    return toolCache.get(name) ?? null;
  }

  let found: string | null = null;
  try {
    const { stdout } = await execFileAsync("which", [name]);
    found = stdout.trim().split("\n")[0] || null;
  } catch {
  }

  toolCache.set(name, found);
  return found;
}

function createPreviewKey(filePath: string, stats: fs.Stats, variant: string): string {
  return createHash("sha1").update(`${variant}\0${filePath}\0${stats.mtimeMs}\0${stats.size}`).digest("hex");
}

function previewCachePath(key: string, extension: string): string {
  return path.join(PREVIEW_CACHE_DIR, `${key}${extension}`);
}

function touchPreviewFile(filePath: string) {
  try {
    const now = new Date();
    fs.utimesSync(filePath, now, now);
  } catch {
  }
}

function prunePreviewCache() {
  try {
    const files = fs.readdirSync(PREVIEW_CACHE_DIR).map((name) => {
      const filePath = path.join(PREVIEW_CACHE_DIR, name);
      const stats = fs.statSync(filePath);
      return { filePath, size: stats.size, mtimeMs: stats.mtimeMs };
    });

    let totalSize = files.reduce((sum, file) => sum + file.size, 0);
    let remaining = files.length;
    if (totalSize <= MAX_PREVIEW_CACHE_BYTES && remaining <= MAX_PREVIEW_CACHE_FILES) {
      return;
    }

    files.sort((left, right) => left.mtimeMs - right.mtimeMs);
    for (const file of files) {
      if (totalSize <= MAX_PREVIEW_CACHE_BYTES * 0.8 && remaining <= MAX_PREVIEW_CACHE_FILES * 0.8) {
        break;
      }

      safeUnlink(file.filePath);
      totalSize -= file.size;
      remaining -= 1;
    }
  } catch {
  }
}

async function runPreviewTool(
  command: string,
  args: string[],
  tempFile: string,
  finalFile: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string | null> {
  try {
    const running = execFileAsync(command, args, { timeout: timeoutMs, signal, maxBuffer: 1024 * 1024 });
    // Run ffmpeg / pdftoppm at low priority so previews never compete with the UI.
    try {
      if (running.child.pid) {
        os.setPriority(running.child.pid, 10);
      }
    } catch {
    }
    await running;

    if (signal.aborted || !fs.existsSync(tempFile) || fs.statSync(tempFile).size === 0) {
      safeUnlink(tempFile);
      return null;
    }

    fs.renameSync(tempFile, finalFile);
    return finalFile;
  } catch {
    safeUnlink(tempFile);
    return null;
  }
}

type RenderResult = { imagePath: string | null; missingTool: boolean };

async function renderPdfPreview(filePath: string, key: string, signal: AbortSignal): Promise<RenderResult> {
  const pdftoppm = await findTool("pdftoppm");
  const command = pdftoppm ?? (await findTool("mutool"));
  if (!command) {
    return { imagePath: null, missingTool: true };
  }

  const tempBase = path.join(PREVIEW_CACHE_DIR, `${key}.tmp`);
  const tempFile = `${tempBase}.png`;
  const args = pdftoppm
    ? ["-png", "-f", "1", "-l", "1", "-r", "80", "-singlefile", filePath, tempBase]
    : ["draw", "-q", "-r", "80", "-o", tempFile, filePath, "1"];

  const imagePath = await runPreviewTool(command, args, tempFile, previewCachePath(key, ".png"), signal, 20000);
  return { imagePath, missingTool: false };
}

const videoSeekCache = new Map<string, number>();

async function getVideoSeekSeconds(filePath: string, signal: AbortSignal): Promise<number> {
  // The still frame and the GIF both need the seek point; probe each video only once.
  let cacheKey = filePath;
  try {
    const stats = fs.statSync(filePath);
    cacheKey = `${filePath}\0${stats.mtimeMs}\0${stats.size}`;
  } catch {
  }

  const cachedSeek = videoSeekCache.get(cacheKey);
  if (cachedSeek !== undefined) {
    return cachedSeek;
  }

  const seek = await probeVideoSeekSeconds(filePath, signal);
  if (!signal.aborted) {
    if (videoSeekCache.size >= 200) {
      videoSeekCache.delete(videoSeekCache.keys().next().value as string);
    }
    videoSeekCache.set(cacheKey, seek);
  }
  return seek;
}

async function probeVideoSeekSeconds(filePath: string, signal: AbortSignal): Promise<number> {
  const ffprobe = await findTool("ffprobe");
  if (!ffprobe) {
    return 1;
  }

  try {
    const { stdout } = await execFileAsync(
      ffprobe,
      ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", filePath],
      { timeout: 10000, signal },
    );
    const duration = Number.parseFloat(stdout.trim());
    return Number.isFinite(duration) && duration > 0 ? Math.min(duration * 0.1, 30) : 1;
  } catch {
    return 1;
  }
}

async function renderVideoStill(filePath: string, key: string, signal: AbortSignal): Promise<RenderResult> {
  const ffmpeg = await findTool("ffmpeg");
  if (!ffmpeg) {
    return { imagePath: null, missingTool: true };
  }

  const finalFile = previewCachePath(key, ".png");
  const tempFile = path.join(PREVIEW_CACHE_DIR, `${key}.tmp.png`);
  const buildArgs = (seek: number) => [
    "-nostdin", "-y", "-v", "error",
    "-ss", seek.toFixed(2),
    "-i", filePath,
    "-an", "-sn",
    "-frames:v", "1",
    "-vf", "scale=480:-1",
    tempFile,
  ];

  const seek = await getVideoSeekSeconds(filePath, signal);
  let imagePath = await runPreviewTool(ffmpeg, buildArgs(seek), tempFile, finalFile, signal, 20000);
  if (!imagePath && !signal.aborted) {
    imagePath = await runPreviewTool(ffmpeg, buildArgs(0), tempFile, finalFile, signal, 20000);
  }

  return { imagePath, missingTool: false };
}

async function renderVideoGif(
  filePath: string,
  key: string,
  signal: AbortSignal,
  width: number,
  fps: number,
): Promise<string | null> {
  const ffmpeg = await findTool("ffmpeg");
  if (!ffmpeg) {
    return null;
  }

  const finalFile = previewCachePath(key, ".gif");
  const tempFile = path.join(PREVIEW_CACHE_DIR, `${key}.tmp.gif`);
  const buildArgs = (seek: number) => [
    "-nostdin", "-y", "-v", "error",
    "-ss", seek.toFixed(2),
    "-t", "3",
    "-i", filePath,
    "-an",
    "-vf", `fps=${fps},scale=${width}:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`,
    "-loop", "0",
    tempFile,
  ];

  const seek = await getVideoSeekSeconds(filePath, signal);
  let gifPath = await runPreviewTool(ffmpeg, buildArgs(seek), tempFile, finalFile, signal, 45000);
  if (!gifPath && !signal.aborted) {
    gifPath = await runPreviewTool(ffmpeg, buildArgs(0), tempFile, finalFile, signal, 45000);
  }

  return gifPath;
}

function partitionExistingEntries(entries: IndexPathConfig[]): {
  directories: IndexPathConfig[];
  files: IndexPathConfig[];
} {
  const directories: IndexPathConfig[] = [];
  const files: IndexPathConfig[] = [];

  for (const entry of entries) {
    try {
      const stats = fs.statSync(entry.path);
      if (stats.isDirectory()) {
        directories.push(entry);
      } else {
        files.push(entry);
      }
    } catch {
    }
  }

  return { directories, files };
}

function readWatcherSnapshot(): WatcherSnapshotData | null {
  try {
    if (!fs.existsSync(WATCHER_SNAPSHOT_FILE)) {
      return null;
    }

    const content = fs.readFileSync(WATCHER_SNAPSHOT_FILE, "utf8");
    const parsed = JSON.parse(content) as Partial<WatcherSnapshotData>;
    if (typeof parsed.signature !== "string" || typeof parsed.updatedAt !== "number") {
      return null;
    }

    return {
      signature: parsed.signature,
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return null;
  }
}

function writeWatcherSnapshot(signature: string) {
  ensureSupportDirectory();
  fs.writeFileSync(
    WATCHER_SNAPSHOT_FILE,
    JSON.stringify({
      signature,
      updatedAt: Date.now(),
    }),
    "utf8",
  );
}

function getFileIcon(filePath: string, isDirectory: boolean): Icon | string {
  if (isDirectory) {
    return Icon.Folder;
  }

  const ext = path.extname(filePath).toLowerCase();

  if ([".js", ".jsx", ".ts", ".tsx", ".py", ".java", ".c", ".cpp", ".go", ".rs", ".rb", ".php"].includes(ext)) {
    return "";
  }

  if ([".jpg", ".jpeg", ".png", ".gif", ".svg", ".webp", ".bmp", ".ico"].includes(ext)) {
    return Icon.Image;
  }

  if ([".pdf", ".doc", ".docx", ".txt", ".md", ".rtf"].includes(ext)) {
    return Icon.BlankDocument;
  }

  if ([".xls", ".xlsx", ".csv"].includes(ext)) {
    return "";
  }

  if ([".mp4", ".avi", ".mov", ".mkv", ".webm", ".flv"].includes(ext)) {
    return Icon.Video;
  }

  if ([".mp3", ".wav", ".flac", ".aac", ".ogg", ".m4a"].includes(ext)) {
    return Icon.Music;
  }

  if ([".zip", ".tar", ".gz", ".7z", ".rar", ".bz2"].includes(ext)) {
    return Icon.Box;
  }

  if ([".exe", ".sh", ".bat", ".app", ".bin"].includes(ext) || !ext) {
    return Icon.Terminal;
  }

  return Icon.BlankDocument;
}

const FUZZY_NO_MATCH = { matches: false, score: 0 };

// Both arguments must already be lowercase (all callers pass pre-lowered strings).
function fuzzyMatch(patternLower: string, textLower: string): { matches: boolean; score: number } {
  if (textLower.includes(patternLower)) {
    return { matches: true, score: 100 };
  }

  let patternIdx = 0;
  let score = 0;
  let consecutiveMatches = 0;

  for (let i = 0; i < textLower.length && patternIdx < patternLower.length; i++) {
    if (textLower[i] === patternLower[patternIdx]) {
      score += 1 + consecutiveMatches;
      consecutiveMatches++;
      patternIdx++;
    } else {
      consecutiveMatches = 0;
    }
  }

  if (patternIdx === patternLower.length) {
    return { matches: true, score };
  }

  return FUZZY_NO_MATCH;
}

function normalizeForSearch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[/\\._\s-]+/g, " ")
    .trim();
}

function stripTrailingSeparators(filePath: string): string {
  if (filePath === path.sep) {
    return filePath;
  }

  return filePath.replace(/[\\/]+$/g, "");
}

function getSearchSegments(text: string): string[] {
  return stripTrailingSeparators(text)
    .toLowerCase()
    .split(/[/\\]+/)
    .map((segment) => segment.trim())
    .filter(Boolean);
}

function getPathLeafName(filePath: string): string {
  const normalizedPath = stripTrailingSeparators(filePath);
  return path.basename(normalizedPath);
}

function getPathParent(filePath: string): string {
  const normalizedPath = stripTrailingSeparators(filePath);
  return path.dirname(normalizedPath);
}

function isPathWithinScope(candidatePath: string, scopePath: string): boolean {
  const normalizedCandidate = stripTrailingSeparators(candidatePath);
  const normalizedScope = stripTrailingSeparators(scopePath);

  return (
    normalizedCandidate === normalizedScope ||
    normalizedCandidate.startsWith(`${normalizedScope}${path.sep}`)
  );
}

function getPathDepth(filePath: string): number {
  return getSearchSegments(filePath).length;
}

function parseRelativeTimeToMs(value: string): number | null {
  const match = value.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/);
  if (!match) {
    return null;
  }

  const amount = Number(match[1]);
  const unit = match[2];

  if (!Number.isFinite(amount) || amount < 0) {
    return null;
  }

  if (unit.startsWith("m")) {
    return amount * 60 * 1000;
  }

  if (unit.startsWith("h")) {
    return amount * 60 * 60 * 1000;
  }

  if (unit.startsWith("d")) {
    return amount * 24 * 60 * 60 * 1000;
  }

  return amount * 7 * 24 * 60 * 60 * 1000;
}

function parseSizeToBytes(value: string): number | null {
  const match = value.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)(b|kb|mb|gb|tb)?$/);
  if (!match) {
    return null;
  }

  const amount = Number(match[1]);
  const unit = match[2] ?? "b";

  if (!Number.isFinite(amount) || amount < 0) {
    return null;
  }

  const unitMultipliers: Record<string, number> = {
    b: 1,
    kb: 1024,
    mb: 1024 * 1024,
    gb: 1024 * 1024 * 1024,
    tb: 1024 * 1024 * 1024 * 1024,
  };

  return amount * unitMultipliers[unit];
}

function wildcardToRegExp(pattern: string): RegExp {
  const escapedPattern = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");

  return new RegExp(escapedPattern, "i");
}

function createIndexEntry(filePath: string): IndexEntry | null {
  const normalizedPath = stripTrailingSeparators(filePath);

  try {
    const stats = fs.statSync(normalizedPath);
    return {
      path: normalizedPath,
      isDirectory: stats.isDirectory(),
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      extension: stats.isDirectory() ? "" : path.extname(normalizedPath).toLowerCase(),
    };
  } catch {
    return null;
  }
}

function parseIndexedLine(line: string): IndexEntry | null {
  if (!line.trim()) {
    return null;
  }

  const parts = line.split("\t");
  if (parts.length >= 5) {
    const indexedPath = stripTrailingSeparators(parts[0]);
    const isDirectory = parts[1] === "1";
    const size = Number(parts[2]);
    const mtimeMs = Number(parts[3]);
    const extension = parts.slice(4).join("\t");

    if (indexedPath && Number.isFinite(size) && Number.isFinite(mtimeMs)) {
      return {
        path: indexedPath,
        isDirectory,
        size,
        mtimeMs,
        extension,
      };
    }
  }

  return createIndexEntry(line);
}

function buildIndexLine(entry: IndexEntry): string {
  return `${entry.path}\t${entry.isDirectory ? "1" : "0"}\t${entry.size}\t${Math.trunc(entry.mtimeMs)}\t${entry.extension}\n`;
}

function createCachedIndexEntry(entry: IndexEntry): CachedIndexEntry {
  const leafName = getPathLeafName(entry.path);
  const normalizedPath = normalizeForSearch(entry.path);

  return {
    ...entry,
    pathLower: entry.path.toLowerCase(),
    leafName,
    leafNameLower: leafName.toLowerCase(),
    normalizedPath,
    normalizedLeafName: normalizeForSearch(leafName),
    normalizedTokens: normalizedPath ? normalizedPath.split(" ") : [],
  };
}

function getCandidateEntries(
  cachedIndexData: CachedIndexData,
  pathScope: string | null,
  searchText: string,
): CachedIndexEntry[] {
  if (!searchText) {
    return cachedIndexData.entries;
  }

  const normalizedTokens = normalizeForSearch(searchText).split(" ").filter(Boolean);
  if (normalizedTokens.length === 0) {
    return cachedIndexData.entries;
  }

  const anchorToken = normalizedTokens.reduce((longest, current) => (current.length > longest.length ? current : longest));
  const prefixKey = anchorToken.slice(0, Math.min(3, anchorToken.length));

  if (!prefixKey) {
    return cachedIndexData.entries;
  }

  const candidateIndexes = cachedIndexData.prefixIndex.get(prefixKey);
  if (!candidateIndexes || candidateIndexes.length === 0) {
    return cachedIndexData.entries;
  }

  if (candidateIndexes.length > cachedIndexData.entries.length * 0.6 && !pathScope) {
    return cachedIndexData.entries;
  }

  return candidateIndexes.map((index) => cachedIndexData.entries[index]);
}

function getEditDistanceWithinLimit(left: string, right: string, limit: number): number | null {
  if (Math.abs(left.length - right.length) > limit) {
    return null;
  }

  const previousRow = Array.from({ length: right.length + 1 }, (_, index) => index);

  for (let leftIndex = 1; leftIndex <= left.length; leftIndex++) {
    let currentRowValue = leftIndex;
    let minRowValue = currentRowValue;

    for (let rightIndex = 1; rightIndex <= right.length; rightIndex++) {
      const substitutionCost = left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1;
      const nextValue = Math.min(
        previousRow[rightIndex] + 1,
        currentRowValue + 1,
        previousRow[rightIndex - 1] + substitutionCost,
      );

      previousRow[rightIndex - 1] = currentRowValue;
      currentRowValue = nextValue;
      minRowValue = Math.min(minRowValue, nextValue);
    }

    previousRow[right.length] = currentRowValue;

    if (minRowValue > limit) {
      return null;
    }
  }

  const distance = previousRow[right.length];
  return distance <= limit ? distance : null;
}

type ParsedSearchQuery = {
  pathScope: string | null;
  searchText: string;
  excludeTerms: string[];
  typeFilter: string | null;
  wildcardPattern: RegExp | null;
  sinceMs: number | null;
  minSizeBytes: number | null;
  maxSizeBytes: number | null;
};

function parseSearchQuery(rawQuery: string): ParsedSearchQuery {
  let workingQuery = rawQuery.trim();
  let pathScope: string | null = null;

  const homeMatch = workingQuery.match(/^(~(?:\/\S*)?)(\s.*)?$/);
  if (homeMatch) {
    workingQuery = `${expandHomePath(homeMatch[1])}${homeMatch[2] ?? ""}`;
  }

  if (workingQuery.startsWith("/")) {
    const firstSpace = workingQuery.indexOf(" ");
    if (firstSpace === -1) {
      pathScope = stripTrailingSeparators(workingQuery);
      workingQuery = "";
    } else {
      pathScope = stripTrailingSeparators(workingQuery.slice(0, firstSpace));
      workingQuery = workingQuery.slice(firstSpace + 1).trim();
    }
  }

  const tokens = workingQuery.split(/\s+/).filter(Boolean);
  const excludeTerms: string[] = [];
  let sinceMs: number | null = null;
  let minSizeBytes: number | null = null;
  let maxSizeBytes: number | null = null;
  let typeFilter: string | null = null;
  const searchTokens: string[] = [];

  for (const token of tokens) {
    if (token.startsWith("-") && token.length > 1) {
      excludeTerms.push(normalizeForSearch(token.slice(1)));
      continue;
    }

    const sinceMatch = token.match(/^since:(.+)$/i);
    if (sinceMatch) {
      sinceMs = parseRelativeTimeToMs(sinceMatch[1]);
      continue;
    }

    const typeMatch = token.match(/^type:(.+)$/i);
    if (typeMatch) {
      typeFilter = typeMatch[1].trim().toLowerCase();
      continue;
    }

    const sizeMatch = token.match(/^size:(<=|>=|=|<|>)?(.+)$/i);
    if (sizeMatch) {
      const operator = sizeMatch[1] || "=";
      const parsedSize = parseSizeToBytes(sizeMatch[2]);

      if (parsedSize !== null) {
        if (operator === ">" || operator === ">=") {
          minSizeBytes = parsedSize;
        } else if (operator === "<" || operator === "<=") {
          maxSizeBytes = parsedSize;
        } else {
          minSizeBytes = parsedSize;
          maxSizeBytes = parsedSize;
        }
      }
      continue;
    }

    searchTokens.push(token);
  }

  const searchText = searchTokens.join(" ").trim();
  const commonExtensions = [
    "png",
    "jpg",
    "jpeg",
    "gif",
    "svg",
    "pdf",
    "doc",
    "docx",
    "txt",
    "md",
    "js",
    "ts",
    "py",
    "java",
    "cpp",
    "c",
    "go",
    "rs",
    "mp4",
    "avi",
    "mov",
    "mp3",
    "wav",
    "zip",
    "tar",
    "gz",
    "xlsx",
    "csv",
    "html",
    "css",
    "json",
  ];

  if (!typeFilter) {
    const queryLower = searchText.toLowerCase();
    typeFilter = commonExtensions.includes(queryLower) && !searchText.includes(" ") ? queryLower : null;
  }

  const wildcardPattern =
    searchText.includes("*") || searchText.includes("?") ? wildcardToRegExp(searchText) : null;

  return {
    pathScope,
    searchText,
    excludeTerms,
    typeFilter,
    wildcardPattern,
    sinceMs,
    minSizeBytes,
    maxSizeBytes,
  };
}

function getScopedResultScore(entry: IndexEntry, pathScope: string): number {
  const normalizedScope = stripTrailingSeparators(pathScope);

  if (entry.path === normalizedScope) {
    return 4000;
  }

  const depthDelta = Math.max(0, getPathDepth(entry.path) - getPathDepth(normalizedScope));
  return 3500 - depthDelta * 10;
}

type PreparedQuery = {
  queryLower: string;
  normalizedQuery: string;
  queryTokens: string[];
  typoLimit: number;
};

// Normalise the query once per search instead of once per index entry.
function prepareQuery(searchQuery: string): PreparedQuery {
  const normalizedQuery = normalizeForSearch(searchQuery);
  return {
    queryLower: searchQuery.toLowerCase(),
    normalizedQuery,
    queryTokens: normalizedQuery.split(" ").filter(Boolean),
    typoLimit: normalizedQuery.length >= 7 ? 2 : 1,
  };
}

function getCachedMatchScore(query: PreparedQuery, entry: CachedIndexEntry): number {
  const { queryLower, normalizedQuery, queryTokens, typoLimit } = query;

  if (!normalizedQuery) {
    return 0;
  }

  let bestScore = 0;

  if (entry.leafNameLower === queryLower || entry.normalizedLeafName === normalizedQuery) {
    bestScore = Math.max(bestScore, 2000);
  } else if (entry.leafNameLower.startsWith(queryLower) || entry.normalizedLeafName.startsWith(normalizedQuery)) {
    bestScore = Math.max(bestScore, 1800);
  } else if (entry.leafNameLower.includes(queryLower) || entry.normalizedLeafName.includes(normalizedQuery)) {
    bestScore = Math.max(bestScore, 1600);
  } else if (entry.pathLower.includes(queryLower)) {
    bestScore = Math.max(bestScore, 1200);
  } else if (entry.normalizedPath.includes(normalizedQuery)) {
    bestScore = Math.max(bestScore, 1100);
  }

  if (queryTokens.length > 1) {
    const matchedTokens = queryTokens.filter((token) =>
      entry.normalizedTokens.some((candidateToken) => candidateToken.includes(token) || token.includes(candidateToken)),
    ).length;

    if (matchedTokens === queryTokens.length) {
      bestScore = Math.max(bestScore, 1750 + matchedTokens * 20);
    } else if (matchedTokens >= Math.max(1, queryTokens.length - 1)) {
      bestScore = Math.max(bestScore, 1300 + matchedTokens * 10);
    }
  }

  if (bestScore > 0) {
    return bestScore;
  }

  const filenameFuzzy = fuzzyMatch(queryLower, entry.leafNameLower);
  if (filenameFuzzy.matches) {
    return 700 + filenameFuzzy.score;
  }

  const pathFuzzy = fuzzyMatch(normalizedQuery, entry.normalizedPath);
  if (pathFuzzy.matches) {
    return 300 + pathFuzzy.score;
  }

  if (normalizedQuery.length >= 4) {
    for (const token of entry.normalizedTokens) {
      const distance = getEditDistanceWithinLimit(normalizedQuery, token, typoLimit);
      if (distance !== null) {
        return distance === 0 ? 1600 : 900 - distance * 100;
      }
    }
  }

  return 0;
}

const TYPE_GROUPS: Record<string, string[]> = {
  images: [".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".bmp", ".ico"],
  image: [".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".bmp", ".ico"],
  documents: [".pdf", ".doc", ".docx", ".txt", ".md", ".rtf"],
  document: [".pdf", ".doc", ".docx", ".txt", ".md", ".rtf"],
  code: [".js", ".jsx", ".ts", ".tsx", ".py", ".java", ".c", ".cpp", ".go", ".rs", ".rb", ".php", ".html", ".css"],
  videos: [".mp4", ".avi", ".mov", ".mkv", ".webm", ".flv"],
  video: [".mp4", ".avi", ".mov", ".mkv", ".webm", ".flv"],
  audio: [".mp3", ".wav", ".flac", ".aac", ".ogg", ".m4a"],
  archives: [".zip", ".tar", ".gz", ".7z", ".rar", ".bz2"],
  archive: [".zip", ".tar", ".gz", ".7z", ".rar", ".bz2"],
};

function matchesRequestedType(entry: CachedIndexEntry, requestedType: string): boolean {
  const normalizedType = requestedType.replace(/^\./, "").toLowerCase();

  if (normalizedType === "folder" || normalizedType === "dir" || normalizedType === "directory") {
    return entry.isDirectory;
  }

  if (normalizedType === "file" || normalizedType === "files") {
    return !entry.isDirectory;
  }


  const group = Object.prototype.hasOwnProperty.call(TYPE_GROUPS, normalizedType) ? TYPE_GROUPS[normalizedType] : undefined;
  if (group) {
    return group.includes(entry.extension);
  }

  return entry.extension === `.${normalizedType}`;
}

function toResultList(matches: ScoredResult[], filesFirst: boolean): Result[] {
  const ordered = filesFirst
    ? [...matches.filter((match) => !match.entry.isDirectory), ...matches.filter((match) => match.entry.isDirectory)]
    : matches;

  return ordered.map((match) => ({
    path: match.entry.path,
    isDirectory: match.entry.isDirectory,
    size: match.entry.size,
    mtimeMs: match.entry.mtimeMs,
    extension: match.entry.extension,
  }));
}

function formatTimestamp(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "Unknown";
  }

  return new Date(timestampMs).toLocaleString();
}

// Reused collator: much cheaper than String.prototype.localeCompare, same ordering.
const PATH_COLLATOR = new Intl.Collator();

function shouldRankBefore(candidate: ScoredResult, existing: ScoredResult): boolean {
  if (candidate.score !== existing.score) {
    return candidate.score > existing.score;
  }

  if (candidate.path.length !== existing.path.length) {
    return candidate.path.length < existing.path.length;
  }

  return PATH_COLLATOR.compare(candidate.path, existing.path) < 0;
}

function insertTopResult(results: ScoredResult[], candidate: ScoredResult, maxResults: number) {
  if (results.length === 0) {
    results.push(candidate);
    return;
  }

  // Fast reject: full list and the candidate does not beat the current worst entry.
  if (results.length >= maxResults && !shouldRankBefore(candidate, results[results.length - 1])) {
    return;
  }

  let insertAt = -1;
  for (let i = 0; i < results.length; i++) {
    if (shouldRankBefore(candidate, results[i])) {
      insertAt = i;
      break;
    }
  }

  if (insertAt === -1) {
    if (results.length < maxResults) {
      results.push(candidate);
    }
    return;
  }

  results.splice(insertAt, 0, candidate);
  if (results.length > maxResults) {
    results.pop();
  }
}

function getIndexSource(): IndexSource | null {
  try {
    if (fs.existsSync(ACTIVE_INDEX_FILE)) {
      return {
        path: ACTIVE_INDEX_FILE,
        mtimeMs: fs.statSync(ACTIVE_INDEX_FILE).mtimeMs,
      };
    }
  } catch {
    return null;
  }

  return null;
}

function getIndexFingerprint(source: IndexSource): string {
  return `${source.path}:${source.mtimeMs}`;
}

function readLockData(): LockData | null {
  try {
    if (!fs.existsSync(LOCK_FILE)) {
      return null;
    }

    const content = fs.readFileSync(LOCK_FILE, "utf8");
    const parsed = JSON.parse(content) as Partial<LockData>;
    if (typeof parsed.pid !== "number" || typeof parsed.startedAt !== "number") {
      return null;
    }

    return {
      pid: parsed.pid,
      startedAt: parsed.startedAt,
    };
  } catch {
    return null;
  }
}

function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function removeStaleLockIfNeeded() {
  if (!fs.existsSync(LOCK_FILE)) {
    return;
  }

  const lockData = readLockData();
  if (!lockData || !isProcessRunning(lockData.pid)) {
    safeUnlink(LOCK_FILE);
  }
}

function isExternalIndexBuildActive(ownsLock: boolean): boolean {
  if (ownsLock) {
    return false;
  }

  removeStaleLockIfNeeded();
  const lockData = readLockData();
  return Boolean(lockData && lockData.pid !== process.pid && isProcessRunning(lockData.pid));
}

function acquireIndexLock(): boolean {
  ensureSupportDirectory();
  removeStaleLockIfNeeded();

  try {
    const fd = fs.openSync(LOCK_FILE, "wx");
    fs.writeFileSync(
      fd,
      JSON.stringify({
        pid: process.pid,
        startedAt: Date.now(),
      }),
      "utf8",
    );
    fs.closeSync(fd);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw error;
  }
}

function cleanupLegacyArtifacts() {
  safeUnlink(LEGACY_SYSTEM_INDEX_FILE);
  safeUnlink(LEGACY_SYSTEM_TEMP_FILE);
}

function cleanupSupportArtifacts(ownsLock: boolean) {
  ensureSupportDirectory();
  cleanupLegacyArtifacts();
  removeStaleLockIfNeeded();

  if (!ownsLock && !isExternalIndexBuildActive(false)) {
    safeUnlink(TEMP_INDEX_FILE);
    safeUnlink(LEGACY_SUPPORT_TEMP_FILE);
  }

  if (fs.existsSync(ACTIVE_INDEX_FILE)) {
    safeUnlink(LEGACY_SUPPORT_INDEX_FILE);
  }
}

async function openTerminal(dirPath: string) {
  try {
    const userShell = process.env.SHELL || "bash";

    const terminals = ["kitty", "konsole", "gnome-terminal", "xfce4-terminal", "alacritty", "xterm"];

    let opened = false;

    for (const term of terminals) {
      try {
        await execAsync(`command -v ${term}`);
        await execAsync(`${term} -e ${userShell} -c "cd '${dirPath}'; clear; exec ${userShell}"`);
        opened = true;
        break;
      } catch {
        continue;
      }
    }

    if (!opened) {
      throw new Error(
        "No compatible terminal found. Install kitty, konsole, gnome-terminal, alacritty, or xterm.",
      );
    }

    showToast({
      style: Toast.Style.Success,
      title: "Terminal opened",
    });
  } catch (e) {
    showToast({
      style: Toast.Style.Failure,
      title: "Failed to open terminal",
      message: e instanceof Error ? e.message : String(e),
    });
  }
}

export default function Command() {
  const preferences = getPreferenceValues<Preferences>();
  const reindexIntervalMs = getReindexIntervalMs(preferences.reindexAfterMinutes);
  const maxResults = getMaxResults(preferences.maxResults);
  const showFilesFirst = preferences.showFilesFirst ?? true;
  const animatedVideoPreview = preferences.animatedVideoPreview ?? true;
  const gifWidth = getGifWidth(preferences.gifWidth);
  const gifFrameRate = getGifFrameRate(preferences.gifFrameRate);
  const config = useMemo(() => loadIndexConfig(preferences.configFile), [preferences.configFile]);
  const hasNoIndexPaths = !config.error && config.entries.length === 0;
  const hasWatchers = config.entries.some((entry) => entry.watcher.length > 0);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Result[]>([]);
  const [loading, setLoading] = useState(false);
  const [indexStatus, setIndexStatus] = useState<IndexStatus>("idle");
  const [filterType, setFilterType] = useState<string>("all");
  const [hasIndex, setHasIndex] = useState(false);
  const [indexedCount, setIndexedCount] = useState<number | null>(null);
  const [selectedItemPath, setSelectedItemPath] = useState<string>("");
  const [selectedItemDetails, setSelectedItemDetails] = useState<SelectedItemDetails | null>(null);
  const [preview, setPreview] = useState<FilePreview | null>(null);

  const currentSearchAbort = useRef<AbortController | null>(null);
  const indexingProcess = useRef<ReturnType<typeof spawn> | null>(null);
  const hasInitialized = useRef(false);
  const hasLock = useRef(false);
  const latestQueryRef = useRef("");
  const latestFilterTypeRef = useRef("all");
  const indexFingerprintRef = useRef<string | null>(null);
  const searchGenerationRef = useRef(0);
  const cachedIndexRef = useRef<CachedIndexData | null>(null);
  const cachedIndexFingerprintRef = useRef<string | null>(null);
  const cachedIndexPromiseRef = useRef<Promise<CachedIndexData> | null>(null);

  latestQueryRef.current = query;
  latestFilterTypeRef.current = filterType;

  function releaseOwnedLock() {
    if (!hasLock.current) {
      return;
    }

    safeUnlink(LOCK_FILE);
    hasLock.current = false;
  }

  function invalidateCachedIndex() {
    cachedIndexRef.current = null;
    cachedIndexFingerprintRef.current = null;
    cachedIndexPromiseRef.current = null;
  }

  async function getFdCommand(): Promise<string | null> {
    try {
      await execAsync("which fd");
      return "fd";
    } catch {
      try {
        await execAsync("which fdfind");
        return "fdfind";
      } catch {
        showToast({
          style: Toast.Style.Failure,
          title: "fd not found",
          message: "Install fd-find: sudo apt install fd-find",
        });
        return null;
      }
    }
  }

  function getIndexBuildArgs(settings: { hidden: boolean; exclude: string[] }, targetPaths: string[]) {
    const args = ["--absolute-path", "--no-follow", "--type", "f", "--type", "d"];

    if (settings.hidden) {
      args.push("--hidden");
    } else {
      args.push("--no-hidden");
    }

    for (const pattern of settings.exclude) {
      args.push("--exclude", pattern);
    }

    args.push(".", ...targetPaths);
    return args;
  }

  async function scanWithFd(
    fdCmd: string,
    args: string[],
    onEntry: (entry: IndexEntry) => Promise<void> | void,
    trackProcess = false,
  ) {
    const child = spawn(fdCmd, args);
    if (trackProcess) {
      indexingProcess.current = child;
    }

    if (!child.stdout || !child.stderr) {
      throw new Error("fd process streams are unavailable");
    }

    let stderrOutput = "";
    child.stderr.on("data", (chunk) => {
      stderrOutput += chunk.toString();
    });

    const rl = readline.createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });

    const exitCodePromise = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve(code));
    });

    for await (const line of rl) {
      const entry = createIndexEntry(line);
      if (!entry) {
        continue;
      }

      await onEntry(entry);
    }

    const exitCode = await exitCodePromise;
    if (exitCode !== 0) {
      throw new Error(stderrOutput.trim() || `fd exited with code ${exitCode}`);
    }
  }

  async function showConfigStatus() {
    if (config.error) {
      showToast({
        style: Toast.Style.Failure,
        title: "Config problem",
        message: config.error,
      });
      return;
    }

    if (config.createdDefault) {
      showToast({
        style: Toast.Style.Success,
        title: "Created config file",
        message: `${config.configFile} - add index paths to it to start indexing`,
      });
    }
  }

  async function computeWatcherSignature(fdCmd: string): Promise<string | null> {
    // Each watched path is scanned with the hidden/exclude settings of the index path that declares it.
    const targets = new Map<string, { path: string; hidden: boolean; exclude: string[] }>();

    for (const entry of config.entries) {
      for (const watcherPath of entry.watcher) {
        targets.set(`${watcherPath}\u0000${entry.hidden}\u0000${entry.exclude.join("\u0001")}`, {
          path: watcherPath,
          hidden: entry.hidden,
          exclude: entry.exclude,
        });
      }
    }

    if (targets.size === 0) {
      return null;
    }

    const hash = createHash("sha256");
    let foundAnyTarget = false;

    for (const target of targets.values()) {
      let isDirectory: boolean;
      try {
        isDirectory = fs.statSync(target.path).isDirectory();
      } catch {
        continue;
      }

      foundAnyTarget = true;

      if (isDirectory) {
        await scanWithFd(fdCmd, getIndexBuildArgs(target, [target.path]), (entry) => {
          hash.update(buildIndexLine(entry));
        });
      } else {
        const entry = createIndexEntry(target.path);
        if (entry) {
          hash.update(buildIndexLine(entry));
        }
      }
    }

    return foundAnyTarget ? hash.digest("hex") : "missing-watchers";
  }

  async function loadCachedIndex(source: IndexSource): Promise<CachedIndexData> {
    const fingerprint = getIndexFingerprint(source);

    if (cachedIndexRef.current && cachedIndexFingerprintRef.current === fingerprint) {
      return cachedIndexRef.current;
    }

    if (cachedIndexPromiseRef.current && cachedIndexFingerprintRef.current === fingerprint) {
      return cachedIndexPromiseRef.current;
    }

    cachedIndexFingerprintRef.current = fingerprint;
    cachedIndexPromiseRef.current = (async () => {
      const cachedIndexData: CachedIndexData = {
        entries: [],
        prefixIndex: new Map<string, number[]>(),
      };
      cachedIndexRef.current = cachedIndexData;
      const fileStream = createReadStream(source.path, { encoding: "utf8" });
      const rl = readline.createInterface({
        input: fileStream,
        crlfDelay: Infinity,
      });

      try {
        let processedCount = 0;

        for await (const line of rl) {
          const entry = parseIndexedLine(line);
          if (!entry) {
            continue;
          }

          const cachedEntry = createCachedIndexEntry(entry);
          const entryIndex = cachedIndexData.entries.length;
          cachedIndexData.entries.push(cachedEntry);

          const prefixKeys = new Set<string>();

          for (const token of cachedEntry.normalizedTokens) {
            const maxPrefixLength = Math.min(3, token.length);
            for (let prefixLength = 1; prefixLength <= maxPrefixLength; prefixLength++) {
              prefixKeys.add(token.slice(0, prefixLength));
            }
          }

          for (const key of prefixKeys) {
            const existing = cachedIndexData.prefixIndex.get(key);
            if (existing) {
              existing.push(entryIndex);
            } else {
              cachedIndexData.prefixIndex.set(key, [entryIndex]);
            }
          }

          processedCount += 1;
          if (processedCount % CACHE_LOAD_YIELD_EVERY === 0) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        }
        cachedIndexPromiseRef.current = null;

        if (latestQueryRef.current.trim() || latestFilterTypeRef.current !== "all") {
          setImmediate(() => {
            void runSearch(latestQueryRef.current);
          });
        }

        return cachedIndexData;
      } finally {
        cachedIndexPromiseRef.current = null;
        rl.close();
        if (!fileStream.destroyed) {
          fileStream.destroy();
        }
      }
    })();

    return cachedIndexPromiseRef.current;
  }

  async function runSearch(q: string) {
    const searchGeneration = ++searchGenerationRef.current;

    if (currentSearchAbort.current) {
      currentSearchAbort.current.abort();
    }

    currentSearchAbort.current = new AbortController();
    const abortSignal = currentSearchAbort.current.signal;

    const source = getIndexSource();
    if (!source) {
      if (searchGeneration === searchGenerationRef.current) {
        setResults([]);
        setLoading(false);
        setHasIndex(false);
        indexFingerprintRef.current = null;
      }
      return;
    }

    setHasIndex(true);
    indexFingerprintRef.current = getIndexFingerprint(source);
    setLoading(true);
    void loadCachedIndex(source);
    const {
      pathScope,
      searchText,
      excludeTerms,
      typeFilter,
      wildcardPattern,
      sinceMs,
      minSizeBytes,
      maxSizeBytes,
    } = parseSearchQuery(q);

    const filterExtensions: { [key: string]: string[] } = {
      images: [".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".bmp", ".ico"],
      documents: [".pdf", ".doc", ".docx", ".txt", ".md", ".rtf"],
      code: [".js", ".jsx", ".ts", ".tsx", ".py", ".java", ".c", ".cpp", ".go", ".rs", ".rb", ".php", ".html", ".css"],
      videos: [".mp4", ".avi", ".mov", ".mkv", ".webm", ".flv"],
      audio: [".mp3", ".wav", ".flac", ".aac", ".ogg", ".m4a"],
      archives: [".zip", ".tar", ".gz", ".7z", ".rar", ".bz2"],
    };

    const cachedIndexData = cachedIndexRef.current;
    if (!cachedIndexData) {
      setLoading(true);
      return;
    }

    if (searchGeneration !== searchGenerationRef.current || abortSignal.aborted) {
      return;
    }

    const candidateEntries = getCandidateEntries(cachedIndexData, pathScope, searchText);

    const topMatches: ScoredResult[] = [];
    const preparedQuery = searchText ? prepareQuery(searchText) : null;
    const normalizedScope = pathScope ? stripTrailingSeparators(pathScope) : null;
    const scopePrefix = normalizedScope ? `${normalizedScope}${path.sep}` : null;
    const now = Date.now();
    const filterExtensionList = filterType !== "all" ? filterExtensions[filterType] : undefined;

    const processEntry = (cachedEntry: CachedIndexEntry) => {

      if (normalizedScope && scopePrefix) {
        const entryPath = cachedEntry.path;
        if (entryPath !== normalizedScope && !entryPath.startsWith(scopePrefix)) {
          return;
        }
      }

      if (excludeTerms.some((term) => cachedEntry.normalizedPath.includes(term))) {
        return;
      }

      if (sinceMs !== null && now - cachedEntry.mtimeMs > sinceMs) {
        return;
      }

      if (minSizeBytes !== null && cachedEntry.size < minSizeBytes) {
        return;
      }

      if (maxSizeBytes !== null && cachedEntry.size > maxSizeBytes) {
        return;
      }

      const ext = cachedEntry.extension;

      if (filterExtensionList) {
        if (cachedEntry.isDirectory || !filterExtensionList.includes(ext)) {
          return;
        }
      }

      if (typeFilter && !matchesRequestedType(cachedEntry, typeFilter)) {
        return;
      }

      let matches = false;
      let score = 0;

      if (!searchText) {
        matches = true;
        score = pathScope ? getScopedResultScore(cachedEntry, pathScope) : 50;
      } else if (wildcardPattern) {
        if (wildcardPattern.test(cachedEntry.path) || wildcardPattern.test(cachedEntry.leafName)) {
          matches = true;
          score = cachedEntry.path === searchText ? 2000 : getCachedMatchScore(preparedQuery as PreparedQuery, cachedEntry);
        }
      } else {
        score = getCachedMatchScore(preparedQuery as PreparedQuery, cachedEntry);
        if (score > 0) {
          matches = true;
        }
      }

      if (matches && pathScope && !searchText) {
        score = Math.max(score, getScopedResultScore(cachedEntry, pathScope));
      }

      if (matches) {
        insertTopResult(topMatches, {
          path: cachedEntry.path,
          score,
          entry: cachedEntry,
        }, maxResults);
      }
    };

    try {
      let processedCount = 0;

      for (const cachedEntry of candidateEntries) {
        if (abortSignal.aborted) {
          return;
        }

        processEntry(cachedEntry);
        processedCount += 1;

        if (processedCount % PARTIAL_RESULT_UPDATE_EVERY === 0) {
          if (searchGeneration === searchGenerationRef.current && !abortSignal.aborted) {
            setResults(toResultList(topMatches, showFilesFirst));
          }
        }

        if (processedCount % SEARCH_CHUNK_SIZE === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }

      if (abortSignal.aborted) {
        return;
      }

      const finalResults = toResultList(topMatches, showFilesFirst);

      if (searchGeneration !== searchGenerationRef.current || abortSignal.aborted) {
        return;
      }

      setResults(finalResults);
      setLoading(Boolean(cachedIndexPromiseRef.current));
    } catch (e) {
      if ((e as Error).name === "AbortError" || abortSignal.aborted || searchGeneration !== searchGenerationRef.current) {
        return;
      }

      showToast({
        style: Toast.Style.Failure,
        title: "Search failed",
        message: e instanceof Error ? e.message : String(e),
      });
      setLoading(false);
    }
  }

  async function syncIndexStateFromDisk() {
    cleanupSupportArtifacts(hasLock.current);

    const source = getIndexSource();
    const nextFingerprint = source ? getIndexFingerprint(source) : null;
    const fingerprintChanged = nextFingerprint !== indexFingerprintRef.current;

    setHasIndex(Boolean(source));
    setIndexedCount(source ? readIndexMetadata()?.entryCount ?? null : null);

    if (!indexingProcess.current) {
      if (isExternalIndexBuildActive(hasLock.current)) {
        setIndexStatus(source ? "refreshing" : "building");
      } else {
        setIndexStatus("idle");
      }
    }

    if (!fingerprintChanged) {
      return;
    }

    indexFingerprintRef.current = nextFingerprint;
    invalidateCachedIndex();

    if (!source) {
      setResults([]);
      return;
    }

    void loadCachedIndex(source);

    if (latestQueryRef.current.trim() || latestFilterTypeRef.current !== "all") {
      void runSearch(latestQueryRef.current);
    }
  }

  async function buildIndex(silent = false) {
    if (indexingProcess.current) {
      return;
    }

    if (config.error) {
      if (!silent) {
        showToast({
          style: Toast.Style.Failure,
          title: "Indexing not started",
          message: config.error,
        });
      }
      return;
    }

    if (config.entries.length === 0) {
      return;
    }

    ensureSupportDirectory();
    cleanupSupportArtifacts(hasLock.current);

    const activeSourceBeforeBuild = getIndexSource();
    const hasExistingIndex = Boolean(activeSourceBeforeBuild);
    setHasIndex(hasExistingIndex);

    if (!acquireIndexLock()) {
      setIndexStatus(hasExistingIndex ? "refreshing" : "building");

      if (!silent) {
        showToast({
          style: Toast.Style.Animated,
          title: "Index already rebuilding",
          message: hasExistingIndex
            ? "Using the current index until refresh completes"
            : "Another command instance is building the first index",
        });
      }
      return;
    }

    hasLock.current = true;

    const fdCmd = await getFdCommand();
    if (!fdCmd) {
      releaseOwnedLock();
      setIndexStatus("idle");
      return;
    }

    try {
      await execAsync(`${fdCmd} --version`);
    } catch {
      releaseOwnedLock();
      setIndexStatus("idle");
      showToast({
        style: Toast.Style.Failure,
        title: "fd command failed",
        message: "fd is installed but cannot execute",
      });
      return;
    }

    try {
      setIndexStatus(hasExistingIndex ? "refreshing" : "building");

      if (!silent) {
        showToast({
          style: Toast.Style.Animated,
          title: hasExistingIndex ? "Refreshing index..." : "Indexing filesystem...",
          message: hasExistingIndex ? "Current results remain available" : "This may take a minute",
        });
      }

      safeUnlink(TEMP_INDEX_FILE);
      safeUnlink(LEGACY_SUPPORT_TEMP_FILE);

      const { directories: existingSearchDirs, files: explicitFiles } = partitionExistingEntries(config.entries);
      if (existingSearchDirs.length === 0 && explicitFiles.length === 0) {
        throw new Error(
          config.error ?? `No valid index paths found. Current setting: ${toDisplayList(config.entries.map((entry) => entry.path))}`,
        );
      }

      let entryCount = 0;
      const fileWriter = createWriteStream(TEMP_INDEX_FILE);

      const writeCompleted = new Promise<void>((resolve, reject) => {
        fileWriter.once("error", reject);
        fileWriter.once("close", () => resolve());
      });

      // Index paths can overlap (e.g. "~" plus "~/.config" with hidden files on), so de-duplicate.
      const writtenPaths = config.entries.length > 1 ? new Set<string>() : null;
      const writeEntry = async (entry: IndexEntry) => {
        if (writtenPaths) {
          if (writtenPaths.has(entry.path)) {
            return;
          }
          writtenPaths.add(entry.path);
        }

        entryCount += 1;
        if (!fileWriter.write(buildIndexLine(entry))) {
          await once(fileWriter, "drain");
        }
      };

      for (const fileConfig of explicitFiles) {
        const entry = createIndexEntry(fileConfig.path);
        if (entry) {
          await writeEntry(entry);
        }
      }

      for (const directoryConfig of existingSearchDirs) {
        await scanWithFd(fdCmd, getIndexBuildArgs(directoryConfig, [directoryConfig.path]), writeEntry, true);
      }

      fileWriter.end();
      await writeCompleted;

      fs.renameSync(TEMP_INDEX_FILE, ACTIVE_INDEX_FILE);
      safeUnlink(LEGACY_SUPPORT_INDEX_FILE);
      cleanupLegacyArtifacts();
      writeIndexMetadata(entryCount, config.hash);

      if (hasWatchers) {
        try {
          const watcherSignature = await computeWatcherSignature(fdCmd);
          if (watcherSignature) {
            writeWatcherSnapshot(watcherSignature);
          }
        } catch {
        }
      } else {
        safeUnlink(WATCHER_SNAPSHOT_FILE);
      }

      indexingProcess.current = null;
      releaseOwnedLock();
      setHasIndex(true);
      setIndexedCount(entryCount);
      setIndexStatus("idle");

      const newSource = getIndexSource();
      indexFingerprintRef.current = newSource ? getIndexFingerprint(newSource) : null;
      invalidateCachedIndex();
      if (newSource) {
        void loadCachedIndex(newSource);
      }

      if (latestQueryRef.current.trim() || latestFilterTypeRef.current !== "all") {
        void runSearch(latestQueryRef.current);
      } else {
        setResults([]);
      }

      if (!silent) {
        showToast({
          style: Toast.Style.Success,
          title: "Indexing complete",
          message: `Indexed ${entryCount} files and directories`,
        });
      }
    } catch (e) {
      const runningProcess = indexingProcess.current as ReturnType<typeof spawn> | null;
      if (runningProcess) {
        runningProcess.kill();
      }

      indexingProcess.current = null;
      safeUnlink(TEMP_INDEX_FILE);
      releaseOwnedLock();
      setHasIndex(Boolean(getIndexSource()));
      setIndexStatus("idle");

      if (!silent || !hasExistingIndex) {
        showToast({
          style: Toast.Style.Failure,
          title: "Indexing failed",
          message: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }

  useEffect(() => {
    if (hasInitialized.current) {
      return;
    }

    hasInitialized.current = true;

    async function initialize() {
      cleanupSupportArtifacts(hasLock.current);

      if (hasNoIndexPaths) {
        safeUnlink(ACTIVE_INDEX_FILE);
        safeUnlink(INDEX_METADATA_FILE);
        safeUnlink(WATCHER_SNAPSHOT_FILE);
      }

      const source = getIndexSource();
      setHasIndex(Boolean(source));
      setIndexedCount(source ? readIndexMetadata()?.entryCount ?? null : null);
      indexFingerprintRef.current = source ? getIndexFingerprint(source) : null;
      invalidateCachedIndex();
      if (!hasWatchers) {
        safeUnlink(WATCHER_SNAPSHOT_FILE);
      }
      if (source) {
        void loadCachedIndex(source);
      }

      if (environment.launchType !== LaunchType.UserInitiated) {
        await syncIndexStateFromDisk();
        return;
      }

      await showConfigStatus();

      const latestSource = getIndexSource();
      let watcherTriggeredRebuild = false;

      if (latestSource && hasWatchers) {
        const fdCmd = await getFdCommand();
        if (fdCmd) {
          try {
            const currentWatcherSignature = await computeWatcherSignature(fdCmd);
            const savedWatcherSnapshot = readWatcherSnapshot();
            watcherTriggeredRebuild =
              Boolean(currentWatcherSignature) &&
              (!savedWatcherSnapshot || savedWatcherSnapshot.signature !== currentWatcherSignature);
          } catch {
          }
        }
      }

      const configChanged =
        Boolean(latestSource) && !config.error && readIndexMetadata()?.configHash !== config.hash;

      const needsRebuild =
        !latestSource ||
        !fs.existsSync(ACTIVE_INDEX_FILE) ||
        Date.now() - latestSource.mtimeMs > reindexIntervalMs ||
        watcherTriggeredRebuild ||
        configChanged;

      if (needsRebuild) {
        if (watcherTriggeredRebuild) {
          showToast({
            style: Toast.Style.Animated,
            title: "Watcher change detected",
            message: "Refreshing index because a watched path changed",
          });
        } else if (configChanged) {
          showToast({
            style: Toast.Style.Animated,
            title: "Configuration changed",
            message: "Refreshing index because the config file changed",
          });
        }
        void buildIndex(Boolean(latestSource));
      } else {
        await syncIndexStateFromDisk();
      }
    }

    void initialize();

    return () => {
      if (indexingProcess.current) {
        indexingProcess.current.kill();
      } else {
        releaseOwnedLock();
      }

      if (currentSearchAbort.current) {
        currentSearchAbort.current.abort();
      }
    };
  }, [reindexIntervalMs, config.hash]);

  useEffect(() => {
    const timer = setInterval(() => {
      void syncIndexStateFromDisk();
    }, INDEX_REFRESH_POLL_MS);

    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!query.trim() && filterType === "all") {
      setResults([]);
      setLoading(false);
      return;
    }

    if (!hasIndex) {
      setResults([]);
      setLoading(false);
      return;
    }

    void runSearch(query);
  }, [query, filterType, hasIndex]);

  useEffect(() => {
    if (!selectedItemPath) {
      setSelectedItemDetails(null);
      return;
    }

    const selectedResult = results.find((item) => item.path === selectedItemPath);
    if (!selectedResult) {
      setSelectedItemDetails(null);
      return;
    }

    try {
      const stats = fs.statSync(stripTrailingSeparators(selectedItemPath));
      setSelectedItemDetails({
        path: selectedItemPath,
        createdAt: formatTimestamp(stats.birthtimeMs),
        modifiedAt: formatTimestamp(stats.mtimeMs),
        size: stats.size,
        folderContents: selectedResult.isDirectory
          ? buildFolderContentsMarkdown(selectedItemPath, showFilesFirst, isHiddenAllowedFor(config, selectedItemPath))
          : undefined,
      });
    } catch {
      setSelectedItemDetails({
        path: selectedItemPath,
        createdAt: "Unknown",
        modifiedAt: formatTimestamp(selectedResult.mtimeMs ?? 0),
        size: selectedResult.size,
      });
    }
  }, [results, selectedItemPath]);

  useEffect(() => {
    if (!selectedItemPath) {
      return;
    }

    const filePath = stripTrailingSeparators(selectedItemPath);
    const extension = path.extname(filePath).toLowerCase();
    const kind = getPreviewKind(filePath);
    if (!kind) {
      return;
    }

    let stats: fs.Stats;
    try {
      stats = fs.statSync(filePath);
    } catch {
      return;
    }

    if (!stats.isFile()) {
      return;
    }

    const controller = new AbortController();
    const signal = controller.signal;
    const publish = (next: Omit<FilePreview, "path">) => {
      if (!signal.aborted) {
        setPreview({ path: selectedItemPath, ...next });
      }
    };

    void (async () => {
      if (kind === "code") {
        const code = readCodePreview(filePath, stats.size);
        if (code) {
          publish({ codeText: code.text, language: Object.prototype.hasOwnProperty.call(CODE_LANGUAGES, extension) ? CODE_LANGUAGES[extension] : "", truncated: code.truncated });
        }
        return;
      }

      try {
        fs.mkdirSync(PREVIEW_CACHE_DIR, { recursive: true });
      } catch {
        return;
      }

      // Debounce: holding an arrow key through results must not spawn pdftoppm/ffmpeg for every row.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, PREVIEW_DEBOUNCE_MS);
        signal.addEventListener("abort", () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
      if (signal.aborted) {
        return;
      }

      if (kind === "pdf") {
        const cached = previewCachePath(createPreviewKey(filePath, stats, "pdf"), ".png");
        if (fs.existsSync(cached)) {
          touchPreviewFile(cached);
          publish({ imagePath: cached });
          return;
        }

        const rendered = await renderPdfPreview(filePath, createPreviewKey(filePath, stats, "pdf"), signal);
        if (rendered.imagePath) {
          publish({ imagePath: rendered.imagePath });
          prunePreviewCache();
        } else if (rendered.missingTool) {
          publish({ note: "Install poppler-utils (pdftoppm) or mupdf-tools (mutool) to preview PDFs." });
        }
        return;
      }

      const stillKey = createPreviewKey(filePath, stats, "video-still");
      let stillPath: string | null = previewCachePath(stillKey, ".png");
      if (fs.existsSync(stillPath)) {
        touchPreviewFile(stillPath);
      } else {
        const rendered = await renderVideoStill(filePath, stillKey, signal);
        if (rendered.missingTool) {
          publish({ note: "Install ffmpeg to preview videos." });
          return;
        }
        stillPath = rendered.imagePath;
      }

      if (!stillPath || signal.aborted) {
        return;
      }

      publish({ imagePath: stillPath });

      if (animatedVideoPreview) {
        const gifKey = createPreviewKey(filePath, stats, `video-gif-${gifWidth}-${gifFrameRate}`);
        let gifPath: string | null = previewCachePath(gifKey, ".gif");
        if (fs.existsSync(gifPath)) {
          touchPreviewFile(gifPath);
        } else {
          gifPath = await renderVideoGif(filePath, gifKey, signal, gifWidth, gifFrameRate);
        }

        if (gifPath) {
          publish({ imagePath: stillPath, gifPath });
        }
      }

      prunePreviewCache();
    })();

    return () => controller.abort();
  }, [selectedItemPath, animatedVideoPreview, gifWidth, gifFrameRate]);

  const isBusy = loading || indexStatus !== "idle";
  const searchBarPlaceholder =
    indexStatus !== "idle" ? "Indexing filesystem..." : "Search for files...";
  const navigationTitle = indexedCount !== null ? `Indexed ${indexedCount.toLocaleString()} files` : undefined;

  return (
    <List
      isLoading={isBusy}
      filtering={false}
      isShowingDetail
      searchBarPlaceholder={searchBarPlaceholder}
      navigationTitle={navigationTitle}
      onSearchTextChange={setQuery}
      onSelectionChange={setSelectedItemPath}
      searchBarAccessory={
        <List.Dropdown tooltip="Filter by File Type" value={filterType} onChange={setFilterType}>
          <List.Dropdown.Item title="All Files" value="all" />
          <List.Dropdown.Item title="Images" value="images" />
          <List.Dropdown.Item title="Documents" value="documents" />
          <List.Dropdown.Item title="Code" value="code" />
          <List.Dropdown.Item title="Videos" value="videos" />
          <List.Dropdown.Item title="Audio" value="audio" />
          <List.Dropdown.Item title="Archives" value="archives" />
        </List.Dropdown>
      }
      throttle
    >
      {indexStatus === "building" && !hasIndex && (
        <List.EmptyView
          icon={Icon.MagnifyingGlass}
          title="Indexing filesystem..."
          description="Building the first search index. This may take a minute."
        />
      )}

      {indexStatus === "refreshing" && !results.length && !query && hasIndex && (
        <List.EmptyView
          icon={Icon.MagnifyingGlass}
          title="Updating index in background..."
          description="You can search now. Results will refresh when the new index is ready."
        />
      )}

      {!isBusy && !hasIndex && !hasNoIndexPaths && (
        <List.EmptyView
          icon={Icon.XMarkCircle}
          title="No index available"
          description="Build the index to start searching your filesystem."
          actions={
            <ActionPanel>
              <Action
                title="Build Index"
                icon={Icon.RotateClockwise}
                onAction={() => void buildIndex(false)}
              />
            </ActionPanel>
          }
        />
      )}

      {!isBusy && !results.length && query && hasIndex && (
        <List.EmptyView
          icon={Icon.XMarkCircle}
          title="No results found"
          description={`No files matching "${query}"`}
          actions={
            <ActionPanel>
              <Action
                title="Rebuild Index"
                icon={Icon.RotateClockwise}
                onAction={() => void buildIndex(false)}
              />
            </ActionPanel>
          }
        />
      )}

      {!isBusy && !results.length && !query && hasIndex && (
        <List.EmptyView
          icon={Icon.MagnifyingGlass}
          title="Search your filesystem"
          actions={
            <ActionPanel>
              <Action
                title="Rebuild Index Now"
                icon={Icon.RotateClockwise}
                shortcut={{ modifiers: ["cmd"], key: "r" }}
                onAction={() => void buildIndex(false)}
              />
            </ActionPanel>
          }
        />
      )}

      {results.map((item) => {
        const normalizedItemPath = stripTrailingSeparators(item.path);
        const filename = getPathLeafName(normalizedItemPath);
        const parentDir = getPathParent(normalizedItemPath);
        const ext = item.extension || path.extname(normalizedItemPath).toLowerCase();
        const isSelected = selectedItemPath === item.path;
        const activeDetails = isSelected && selectedItemDetails?.path === item.path ? selectedItemDetails : null;
        const createdAt = activeDetails?.createdAt ?? "Unknown";
        const modifiedAt = activeDetails?.modifiedAt ?? formatTimestamp(item.mtimeMs ?? 0);
        const liveSize = activeDetails?.size ?? item.size;

        const imageExts = [".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".bmp", ".ico"];
        const isImage = imageExts.includes(ext);
        const icon = isImage ? { source: normalizedItemPath } : getFileIcon(normalizedItemPath, item.isDirectory);
        // The markdown pane holds only content; name, parent and path are shown in the metadata.
        const activePreview = isSelected && preview?.path === item.path ? preview : null;
        const detailMarkdown = isImage
          ? `![Preview](${pathToFileURL(normalizedItemPath).href})`
          : item.isDirectory
            ? activeDetails?.folderContents ?? ""
            : activePreview
              ? buildPreviewMarkdown(activePreview)
              : "";

        const accessories = [];
        if (item.size !== undefined && !item.isDirectory) {
          accessories.push({ text: formatFileSize(liveSize ?? item.size) });
        } else if (item.isDirectory) {
          accessories.push({ text: "Folder" });
        } else if (ext) {
          accessories.push({ text: ext.toUpperCase().replace(".", "") });
        }

        return (
          <List.Item
            key={item.path}
            id={item.path}
            title={filename}
            subtitle={parentDir}
            icon={icon}
            accessories={accessories}
            detail={
              <List.Item.Detail
                markdown={detailMarkdown}
                metadata={
                  <List.Item.Detail.Metadata>
                    <List.Item.Detail.Metadata.Label title="Type" text={item.isDirectory ? "Folder" : ext || "File"} />
                    <List.Item.Detail.Metadata.Label title="Size" text={item.isDirectory ? "Folder" : formatFileSize(liveSize ?? 0)} />
                    <List.Item.Detail.Metadata.Label title="Created" text={createdAt} />
                    <List.Item.Detail.Metadata.Label title="Modified" text={modifiedAt} />
                    <List.Item.Detail.Metadata.Separator />
                    <List.Item.Detail.Metadata.Label title="Name" text={filename} />
                    <List.Item.Detail.Metadata.Label title="Parent" text={parentDir} />
                    <List.Item.Detail.Metadata.Link title="Path" target={normalizedItemPath} text={normalizedItemPath} />
                  </List.Item.Detail.Metadata>
                }
              />
            }
            actions={
              <ActionPanel>
                <ActionPanel.Section title="File Actions">
                  <Action.Open title="Open" target={item.path} />
                  <Action.Open
                    title="Open Parent Folder"
                    target={parentDir}
                    shortcut={{ modifiers: ["cmd", "shift"], key: "o" }}
                  />
                  {item.isDirectory && (
                    <Action
                      title="Open Terminal Here"
                      icon={Icon.Terminal}
                      shortcut={{ modifiers: ["cmd"], key: "t" }}
                      onAction={() => void openTerminal(item.path)}
                    />
                  )}
                </ActionPanel.Section>
                <ActionPanel.Section title="Copy">
                  <Action.CopyToClipboard
                    title="Copy Full Path"
                    content={item.path}
                    shortcut={{ modifiers: ["cmd"], key: "c" }}
                  />
                  <Action.CopyToClipboard
                    title="Copy Name"
                    content={filename}
                    shortcut={{ modifiers: ["cmd", "shift"], key: "c" }}
                  />
                  <Action.CopyToClipboard
                    title="Copy Parent Directory"
                    content={parentDir}
                    shortcut={{ modifiers: ["cmd", "shift"], key: "d" }}
                  />
                </ActionPanel.Section>
                <ActionPanel.Section title="Index Management">
                  <Action
                    title="Rebuild Index"
                    icon={Icon.RotateClockwise}
                    shortcut={{ modifiers: ["cmd"], key: "r" }}
                    onAction={() => void buildIndex(false)}
                  />
                </ActionPanel.Section>
              </ActionPanel>
            }
          />
        );
      })}
    </List>
  );
}
