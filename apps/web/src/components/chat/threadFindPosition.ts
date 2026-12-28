import type { ThreadFindStart } from "./threadFind";
import { collectThreadFindRanges } from "./threadFindHighlights";

const MATCH_BLOCK_SIZE = 256;
const MAX_BLOCK_CHARACTERS = 16_384;

function canMeasureBlocks(node: Node): boolean {
  for (let element = node.parentElement; element; element = element.parentElement) {
    const style = getComputedStyle(element);
    if (
      element.hasAttribute("hidden") ||
      style.display === "none" ||
      style.visibility !== "visible" ||
      style.contentVisibility === "hidden" ||
      style.transform !== "none" ||
      style.rotate !== "none" ||
      style.scale !== "none" ||
      style.translate !== "none" ||
      style.perspective !== "none"
    )
      return false;
  }
  return true;
}

function firstOccurrence(matches: ReturnType<typeof collectThreadFindRanges>, top: number): number {
  let index = 0;
  // Matches are in DOM order. Equal endpoints put the entire scan in one text node.
  // Empty ranges have a bottom of zero, which can count as visible for a negative top.
  if (matches.length >= MATCH_BLOCK_SIZE && top >= 0) {
    const first = matches[0]!.range;
    if (first.getBoundingClientRect().bottom > top) return matches[0]!.occurrence;
    const node = first.startContainer;
    if (node === matches.at(-1)!.range.endContainer && canMeasureBlocks(node)) {
      const block = first.cloneRange();
      while (index + MATCH_BLOCK_SIZE <= matches.length) {
        const start = matches[index]!.range.startOffset;
        const end = matches[index + MATCH_BLOCK_SIZE - 1]!.range.endOffset;
        // Sparse matches can span thousands of unrelated lines.
        if (end - start > MAX_BLOCK_CHARACTERS) break;
        block.setStart(node, start);
        block.setEnd(node, end);
        // A bounding box can omit zero-width fragments of collapsed whitespace.
        const rects = block.getClientRects();
        if (!rects.length || !Array.from(rects).every((rect) => rect.bottom <= top)) break;
        index += MATCH_BLOCK_SIZE;
      }
    }
  }
  for (; index < matches.length; index++) {
    const match = matches[index]!;
    if (match.range.getBoundingClientRect().bottom > top) return match.occurrence;
  }
  return matches.length;
}

export function readThreadFindPosition(
  container: HTMLElement,
  query: string,
  resolveEntry: (rowId: string) => string | undefined,
  contentInsetEndAdjustment: number,
): ThreadFindStart | undefined {
  const viewport = container.getBoundingClientRect();
  for (const row of container.querySelectorAll<HTMLElement>("[data-timeline-row-id]")) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= viewport.top || rect.top >= viewport.bottom - contentInsetEndAdjustment)
      continue;
    const rowId = row.dataset.timelineRowId;
    const entryId = rowId ? resolveEntry(rowId) : undefined;
    if (!entryId) continue;
    const matches = collectThreadFindRanges(row, query);
    return { entryId, occurrence: firstOccurrence(matches, viewport.top) };
  }
  return undefined;
}
