import type { SessionSearchFilters, SessionSearchMatch } from "./types";

export const SESSION_FIND_ALL_HIGHLIGHT = "arkcode-session-find";
export const SESSION_FIND_CURRENT_HIGHLIGHT = "arkcode-session-find-current";
export const SESSION_FIND_MAX_QUERY_LENGTH = 200;

type FindCategory = SessionSearchMatch["category"];

interface FindSegment {
  node: Text;
  start: number;
  end: number;
  category: FindCategory;
}

interface RootText {
  text: string;
  segments: Array<{ node: Text; start: number; end: number }>;
}

interface HighlightRegistryAccess {
  set(name: string, value: unknown): void;
  delete(name: string): void;
}

type HighlightConstructor = new (...ranges: Range[]) => unknown;

const MAX_RANGES = 1000;
const SENTINEL = "\u0000";
const ROOT_SELECTOR = '[data-message-role="user"] .feed-text-block, [data-message-role="assistant"] .feed-text-block, .feed-tool-details.is-subagent-tool, .feed-tool-details:not(.is-subagent-tool)';
const HIDDEN_SELECTOR = '[hidden], [aria-hidden="true"]';
const SKIPPED_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "INPUT", "SELECT", "OPTION"]);
const BLOCK_TAGS = new Set([
  "P",
  "LI",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "PRE",
  "TD",
  "TH",
  "BLOCKQUOTE",
  "TR",
  "TABLE",
  "UL",
  "OL",
  "HR",
  "SECTION",
  "DIV",
  "ARTICLE",
]);
const SKIP_SELECTORS: Record<FindCategory, string> = {
  user: `${HIDDEN_SELECTOR}, .thinking`,
  assistant: `${HIDDEN_SELECTOR}, .feed-tool-item, .is-subagent-tool, .thinking, .feed-text-footer, .feed-text-meta, .feed-assistant-error, .feed-tool-approvals`,
  subagent: HIDDEN_SELECTOR,
  tool: '[aria-hidden="true"], .thinking',
  session: HIDDEN_SELECTOR,
};

function getHighlightRegistry(): HighlightRegistryAccess | undefined {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistryAccess } }).CSS;
  return css?.highlights;
}

function getHighlightConstructor(): HighlightConstructor | undefined {
  const constructor = (globalThis as { Highlight?: HighlightConstructor }).Highlight;
  return typeof constructor === "function" ? constructor : undefined;
}

function findSegmentIndex(segments: FindSegment[], offset: number): number {
  let low = 0;
  let high = segments.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const segment = segments[middle];
    if (offset < segment.start) high = middle - 1;
    else if (offset >= segment.end) low = middle + 1;
    else return middle;
  }
  return -1;
}

function findNearestBlockAncestor(node: Text, root: HTMLElement): HTMLElement {
  let element = node.parentElement;
  while (element && element !== root) {
    if (BLOCK_TAGS.has(element.tagName)) return element;
    element = element.parentElement;
  }
  return root;
}

function isSkippedTextNode(node: Text, category: FindCategory): boolean {
  const parent = node.parentElement;
  if (!parent) return true;
  if (SKIPPED_TAGS.has(parent.tagName)) return true;
  return parent.closest(SKIP_SELECTORS[category]) !== null;
}

function collectRootText(root: HTMLElement, category: FindCategory): RootText {
  const segments: Array<{ node: Text; start: number; end: number }> = [];
  let text = "";
  let previousBlock: HTMLElement | undefined;
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let walkedNode = walker.nextNode();
  while (walkedNode !== null) {
    const textNode = walkedNode as Text;
    walkedNode = walker.nextNode();
    const value = textNode.nodeValue;
    if (!value) continue;
    if (isSkippedTextNode(textNode, category)) continue;
    const block = findNearestBlockAncestor(textNode, root);
    if (previousBlock !== undefined && previousBlock !== block) text += "\n";
    previousBlock = block;
    const start = text.length;
    text += value;
    segments.push({ node: textNode, start, end: start + value.length });
  }
  return { text, segments };
}

function hiddenRoot(root: HTMLElement, category: FindCategory): boolean {
  // Tool entries can sit in collapsed tool sequence slots marked hidden; find must still reach them.
  const hiddenSelector = category === "tool" ? '[aria-hidden="true"]' : HIDDEN_SELECTOR;
  if (root.closest(`${hiddenSelector}, script, style`)) return true;
  // Closed details content stays searchable so navigating to a match can open the details.
  if (!root.closest("details")) {
    const view = root.ownerDocument.defaultView;
    const style = view?.getComputedStyle(root);
    if (style && (style.display === "none" || style.visibility === "hidden")) return true;
  }
  return false;
}

function classifyRoot(root: HTMLElement): FindCategory | undefined {
  if (root.matches(".feed-tool-details.is-subagent-tool")) return "subagent";
  if (root.matches(".feed-tool-details")) return "tool";
  if (root.closest('[data-message-role="user"]')) return "user";
  if (root.closest('[data-message-role="assistant"]')) return "assistant";
  return undefined;
}

function rootEnabled(category: FindCategory, filters: SessionSearchFilters): boolean {
  if (category === "user") return filters.includeUser;
  if (category === "assistant") return filters.includeAssistant;
  if (category === "tool") return filters.includeToolCalls;
  return filters.includeSubagent;
}

/** Collects case-insensitive substring ranges over visible conversation text for the enabled categories. */
export function collectSessionFindRanges(container: HTMLElement, query: string, filters: SessionSearchFilters, maxRanges = MAX_RANGES): Range[] {
  if (!query) return [];
  const queryLower = query.toLowerCase();
  if (!queryLower || queryLower.includes(SENTINEL)) return [];

  const roots: Array<{ root: HTMLElement; category: FindCategory }> = [];
  for (const root of Array.from(container.querySelectorAll<HTMLElement>(ROOT_SELECTOR))) {
    const category = classifyRoot(root);
    if (!category) continue;
    if (!rootEnabled(category, filters)) continue;
    if (category === "assistant" && root.closest(".is-subagent-tool")) continue;
    if (category === "tool" && root.closest(".is-subagent-tool")) continue;
    if (category === "subagent" && root.parentElement?.closest(".feed-tool-details.is-subagent-tool")) continue;
    if (hiddenRoot(root, category)) continue;
    roots.push({ root, category });
  }
  if (roots.length === 0) return [];

  let text = "";
  const segments: FindSegment[] = [];
  for (const { root, category } of roots) {
    if (text.length > 0) text += SENTINEL;
    const offset = text.length;
    const collected = collectRootText(root, category);
    text += collected.text;
    for (const segment of collected.segments) {
      segments.push({
        node: segment.node,
        start: segment.start + offset,
        end: segment.end + offset,
        category,
      });
    }
  }
  if (segments.length === 0 || text.length === 0) return [];

  const lowerText = text.toLowerCase();
  const ownerDocument = container.ownerDocument ?? document;
  const ranges: Range[] = [];
  let searchFrom = 0;
  while (searchFrom <= lowerText.length - queryLower.length && ranges.length < maxRanges) {
    const index = lowerText.indexOf(queryLower, searchFrom);
    if (index < 0) break;
    const endIndex = index + queryLower.length;
    searchFrom = endIndex;
    const startSegmentIndex = findSegmentIndex(segments, index);
    const endSegmentIndex = findSegmentIndex(segments, endIndex - 1);
    if (startSegmentIndex < 0 || endSegmentIndex < 0) continue;
    if (segments[startSegmentIndex].category !== segments[endSegmentIndex].category) continue;
    const startSegment = segments[startSegmentIndex];
    const endSegment = segments[endSegmentIndex];
    const range = ownerDocument.createRange();
    range.setStart(startSegment.node, index - startSegment.start);
    range.setEnd(endSegment.node, endIndex - endSegment.start);
    ranges.push(range);
  }
  return ranges;
}

export function clearSessionFindHighlights(): void {
  const registry = getHighlightRegistry();
  if (!registry) return;
  registry.delete(SESSION_FIND_ALL_HIGHLIGHT);
  registry.delete(SESSION_FIND_CURRENT_HIGHLIGHT);
}

export function applySessionFindHighlights(ranges: Range[], currentIndex: number): void {
  const registry = getHighlightRegistry();
  if (!registry) return;
  const HighlightCtor = getHighlightConstructor();
  const currentRange = ranges[currentIndex] ?? ranges[0];
  if (!HighlightCtor || ranges.length === 0 || !currentRange) {
    clearSessionFindHighlights();
    return;
  }
  registry.set(SESSION_FIND_ALL_HIGHLIGHT, new HighlightCtor(...ranges));
  registry.set(SESSION_FIND_CURRENT_HIGHLIGHT, new HighlightCtor(currentRange));
}

function elementForNode(node: Node): Element | null {
  return node instanceof Element ? node : node.parentElement;
}

/** Opens closed details ancestors and collapsed tool sequences containing a range. */
export function openClosedDetailsForRange(range: Range, scroller: HTMLElement): boolean {
  let element = elementForNode(range.startContainer);
  let changed = false;
  const sequence = element?.closest<HTMLElement>(".feed-tool-sequence");
  if (sequence) {
    let ancestor: Element | null = element;
    let hiddenInSequence = false;
    while (ancestor && ancestor !== sequence) {
      if (ancestor.hasAttribute("hidden")) {
        hiddenInSequence = true;
        break;
      }
      ancestor = ancestor.parentElement;
    }
    if (hiddenInSequence) {
      const toggle = Array.from(sequence.querySelectorAll<HTMLButtonElement>(".tool-sequence-toggle"))
        .find((button) => button.getAttribute("aria-expanded") === "false");
      if (toggle) {
        toggle.click();
        changed = true;
      }
    }
  }
  const closed: HTMLDetailsElement[] = [];
  while (element && element !== scroller) {
    if (element.tagName === "DETAILS") {
      const details = element as HTMLDetailsElement;
      if (!details.open) closed.push(details);
    }
    element = element.parentElement;
  }
  for (const details of closed) details.open = true;
  return changed || closed.length > 0;
}

/** Scrolls a range into the center of the conversation scroller. */
export function scrollRangeToCenter(range: Range, scroller: HTMLElement): void {
  const scrollerRect = scroller.getBoundingClientRect();
  let rect = range.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    const element = elementForNode(range.startContainer);
    if (!element) return;
    const anchor = element.closest<HTMLElement>(".feed-source-message")
      ?? element.closest<HTMLElement>(".feed-tool-details")
      ?? element.closest<HTMLElement>(".feed-text-block")
      ?? element;
    rect = anchor.getBoundingClientRect();
  }
  if (rect.width === 0 && rect.height === 0) return;
  const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  const delta = rect.top - scrollerRect.top - (scrollerRect.height - rect.height) / 2;
  scroller.scrollTop = Math.min(maxTop, Math.max(0, scroller.scrollTop + delta));
}
