import { Entry } from "./types";

interface Indexed {
  item: Entry;
  text: string;
}

export function buildIndex(items: Entry[]): Indexed[] {
  return items.map((item) => ({
    item,
    // Newline separator stops matches spanning two fields
    text: [item.id, item.name, ...item.tags].join("\n").toLowerCase(),
  }));
}

export function search(index: Indexed[], query: string): Entry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const results: Entry[] = [];

  for (const { item, text } of index) {
    if (words.every((word) => text.includes(word))) results.push(item);
  }

  return results;
}
