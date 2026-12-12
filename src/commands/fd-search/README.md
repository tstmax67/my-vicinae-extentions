# FD Search

Fast filesystem search for Vicinae powered by `fd`, with local indexing, fuzzy matching, filters, and a live detail pane.

## Features

- Fast indexed search across your configured paths
- Exact-first ranking with fuzzy fallback for small typos and missing words
- Path-aware search, so full paths and folder names are handled well
- Query filters for file type, size, and modified time
- Per-path indexing rules (hidden files, exclude patterns, watcher paths) read from a JSON config file
- Files listed before folders (optional), plus a folder contents preview
- Automatic reindex on open when the index is stale
- Watcher-triggered reindex on open when watched files or folders changed
- Right-side preview for images, PDFs (first page), videos (still frame or animated GIF), code and text files, folder contents for folders, and file details for everything else
- Actions to open files, open parent folders, open a terminal, and copy paths

## Requirements

- Vicinae installed
- `fd` or `fdfind` installed

Install `fd`:

**Arch Linux**

```bash
sudo pacman -S fd
```

**Debian / Ubuntu**

```bash
sudo apt install fd-find
```

Then restart Vicinae.

## How Search Works

- Exact matches rank first
- Similar matches come next
- Small typos are tolerated
- Missing-word style queries are supported
- Typing a path (absolute or starting with `~/`) scopes results to that path and its contents

Results appear progressively while searching, so you can start seeing matches before the full ranking pass finishes.


Wildcard search:

```text
*.mp3
*.png
```

Type filter:

```text
type:pdf
type:folder
type:image
```

Time filter:

```text
since:30m
since:12h
since:7d
```

Size filter:

```text
size:10mb
size:>500kb
size:<2gb
```

You can combine filters:



You can also exclude words with `-`:

```text
react -node_modules
```

## Settings

The command settings support:

- `Reindex After (Minutes)`
  Rebuilds the index when you open the extension and the current index is older than this value.
  Clamped between `0.5` and `20`.

- `Max Results`
  Maximum number of results shown.
  Clamped between `10` and `100`.

- `Config File` (required)
  Path to the JSON file that decides what gets indexed (see below). `~/` is supported.
  If the file does not exist it is created containing only a `global` object (no index paths), and nothing is
  indexed until you add `path` objects.

- `Show files before folders`
  When enabled, files are listed before folders. The best matches are still chosen by relevance first,
  then displayed files-first. When disabled, results are ordered purely by relevance.

- `Video Preview`
  Show a short animated GIF for the selected video instead of only a still frame. Needs `ffmpeg`.

- `GIF Width (px)`
  Width of the video preview GIF in pixels (height keeps the aspect ratio). Default `320`, clamped between `120` and `960`.

- `GIF Frame Rate (fps)`
  Frames per second of the video preview GIF. Default `10`, clamped between `1` and `30`.
  Larger sizes and higher frame rates make generation slower and the cached GIFs bigger.

## Config File

The config file is a JSON array of objects.

```json
[
  {
    "global": true,
    "hidden": false,
    "exclude": [".git", "node_modules", "dist", "build", ".cache", ".venv", "venv", "__pycache__"],
    "watcher": []
  },
  {
    "path": "~/Documents"
  },
  {
    "path": "~/projects",
    "exclude": [".git", "dist"],
    "watcher": ["~/projects"]
  },
  {
    "path": "~/.config",
    "hidden": true,
    "exclude": []
  }
]
```

- The object with `"global": true` (or any object without a `path`) holds the defaults used
  whenever an indexed path leaves a property out. Its own missing properties fall back to the built-in
  defaults (`hidden: false`, the exclude list shown above, no watchers).
- Every other object describes one indexed path:

| Property  | Type               | Meaning                                                                                  |
| --------- | ------------------ | ---------------------------------------------------------------------------------------- |
| `path`    | string             | File or folder to index. `~/` is supported.                                              |
| `hidden`  | boolean            | Include hidden files and folders under this path.                                        |
| `exclude` | array of strings   | `fd` exclude patterns for this path. `[]` means "exclude nothing" (it replaces the global list, it is not merged). |
| `watcher` | array of strings   | Files or folders (`~/` supported) that trigger a reindex when they change.               |

- Properties you leave out inherit from the global object. A property you set replaces the global value.
- `exclude` and `watcher` also accept a single semicolon-separated string.
- If the config has no index paths, nothing is indexed and nothing is shown (no error); any previous index is removed.
- Indexing does not start (an error is shown instead) if an object has a missing or empty `path`, or if any `path`
  does not exist.
- Overlapping paths are fine; duplicates are removed from the index (the first listed wins).
- Editing the config file triggers a reindex the next time the command is opened.
- Watched folders are scanned with the `hidden`/`exclude` settings of the index path that lists them.

## Important Notes

- Hidden files are skipped by default
- Entering `/` as an indexed path can make indexing very slow and very large
- Enabling hidden-file indexing can greatly increase index size and may slow down or crash the extension on large systems
- Watcher paths are checked when the command is opened, not as a permanent always-running background watcher

## Previews

Previews are generated only for the selected result and shown in the detail pane.

| Type   | How                                                                 | Needs                                           |
| ------ | ------------------------------------------------------------------- | ----------------------------------------------- |
| Code / text | Any text file (detected by content, so any extension or none): the first ~8 KB (max 60 lines) in a code block. Known extensions get a syntax-highlighting hint. Binary files are skipped, as are likely secrets (`.env*`, `.npmrc`, `.netrc`, SSH private keys, `.pem`, `.key`, ...). | nothing |
| PDF    | First page rendered to an image.                                    | `pdftoppm` (poppler-utils) or `mutool` (mupdf-tools) |
| Video  | A still frame taken ~10% into the video, then (optionally) a 3 second GIF. | `ffmpeg` (and `ffprobe` for choosing the frame) |

- If the needed tool is not installed, the preview pane tells you which one to install.
- Generated images are cached in a `previews` folder in the extension's support directory, keyed by path and modification time, and pruned automatically (about 100 MB / 500 files).
- Whether the GIF actually animates depends on Vicinae's markdown renderer.

## Indexing Behavior

- If no index exists, the extension builds one on first open
- If an index exists and is still fresh, it is used immediately
- If the index is older than the configured reindex time, a refresh starts when you open the extension
- If watcher paths changed, opening the extension can trigger a refresh even before the normal time threshold
- If the config file changed since the index was built, opening the extension triggers a refresh
- Rebuilds write to a temporary file first, then replace the active index when complete

## UI

- The left side shows ranked search results
- The right side shows:
  - image preview for supported image files
  - the contents of the folder for folders (respecting the `hidden` setting of the index path that contains it)
  - a first-page image for PDFs, a still frame or GIF for videos, and the start of the file for code and text files
  - metadata such as type, size, created time, modified time, name, parent, and full path for other items

## Actions

Available actions include:

- Open
- Open Parent Folder
- Open Terminal Here
- Copy Full Path
- Copy Name
- Copy Parent Directory
- Rebuild Index

## License

MIT
