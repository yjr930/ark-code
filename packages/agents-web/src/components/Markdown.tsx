import DOMPurify from "dompurify";
import { marked } from "marked";
import { createContext, useContext, useEffect, useMemo, useRef, type MouseEvent } from "react";
import { parseInternalSessionLink, sessionPermalink } from "../permalinks";
import { FileLinksContext } from "../file-links";
import { enhanceFileLinks } from "../file-link-dom";
import { workspaceImageUrl } from "../markdown-images";
import { observePreview } from "../../../agents/src/ui/conversation/preview-image";

export const MarkdownLineBreaksContext = createContext(true);

const pageScopedHtmlTags = ["style", "script", "link", "meta", "base", "iframe", "form", "object", "embed"];
const pageScopedHtmlSelector = pageScopedHtmlTags.join(", ");

export function Markdown({ source, className = "", resolveImage, onImageOpen, fileBasePath }: { source: string; className?: string; resolveImage?: (source: string) => string; onImageOpen?: (source: string, alt: string) => void; fileBasePath?: string }) {
  const markdownLineBreaks = useContext(MarkdownLineBreaksContext);
  const fileLinks = useContext(FileLinksContext);
  const workspaceId = fileLinks?.workspaceId;
  const workspacePath = fileLinks?.workspacePath;
  const home = fileLinks?.home;
  const resolvedBasePath = fileBasePath ?? fileLinks?.basePath ?? "";
  const article = useRef<HTMLElement>(null);
  const computedHtml = useMemo(() => {
    const resolveImageSource = resolveImage ?? (workspaceId && workspacePath ? (value: string) => workspaceImageUrl(value, workspaceId, workspacePath, home) : undefined);
    const parsed = new DOMParser().parseFromString(marked.parse(source, { async: false, breaks: markdownLineBreaks }) as string, "text/html");
    for (const element of parsed.querySelectorAll(pageScopedHtmlSelector)) element.replaceWith(parsed.createTextNode(element.textContent || ""));
    for (const link of parsed.querySelectorAll("a")) {
      const original = link.getAttribute("href") || "";
      const target = parseInternalSessionLink(original);
      if (target) {
        link.href = sessionPermalink(target.workspaceId, target.sessionId, target.messageId, target.leafEntryId);
        link.dataset.arkcodeLink = original;
      }
    }
    const sanitized = DOMPurify.sanitize(parsed.body.innerHTML);
    const document = new DOMParser().parseFromString(sanitized, "text/html");
    for (const image of document.querySelectorAll("img")) {
      const imageSource = image.getAttribute("src");
      // Only move sanitized sources into the preview queue. Preserve picture/srcset behavior.
      delete image.dataset.arkPreview;
      if (imageSource && resolveImageSource) image.src = resolveImageSource(imageSource);
      if (image.hasAttribute("src") && !image.hasAttribute("srcset") && !image.closest("picture")) {
        image.dataset.arkPreview = image.getAttribute("src")!;
        image.removeAttribute("src");
      }
      image.decoding = "async";
      image.loading = "lazy";
    }
    for (const link of document.querySelectorAll("a")) {
      link.target = link.dataset.arkcodeLink ? "_self" : "_blank";
      link.rel = "noreferrer noopener";
    }
    return document.body.innerHTML;
  }, [source, resolveImage, workspaceId, workspacePath, home, markdownLineBreaks]);
  // Rewriting the article clears the user's text selection and deletes the injected file-link anchors.
  // React compares the dangerouslySetInnerHTML prop object by identity and rewrites the article when that
  // identity changes, so reuse the previous string and object while the rendered html has the same content.
  const previousHtml = useRef(computedHtml);
  const html = computedHtml === previousHtml.current ? previousHtml.current : (previousHtml.current = computedHtml);
  const innerHtml = useMemo(() => ({ __html: html }), [html]);

  useEffect(() => {
    if (article.current && fileLinks?.workspaceId) return enhanceFileLinks(article.current, fileLinks.workspaceId, resolvedBasePath);
  }, [source, html, fileLinks?.workspaceId, resolvedBasePath]);

  useEffect(() => {
    if (!article.current) return;
    const releases = Array.from(article.current.querySelectorAll<HTMLImageElement>("img[data-ark-preview]"), image =>
      observePreview(image, image.dataset.arkPreview!));
    return () => releases.forEach(release => release());
  }, [html, workspaceId, resolvedBasePath]);

  function openImage(event: MouseEvent<HTMLElement>) {
    if (!onImageOpen || !(event.target instanceof HTMLImageElement)) return;
    onImageOpen(event.target.src || event.target.dataset.arkPreview || "", event.target.alt || "Image");
  }

  return <article key={JSON.stringify([fileLinks?.workspaceId, resolvedBasePath])} ref={article} className={`markdown-body ${className}`.trim()} onClick={openImage} dangerouslySetInnerHTML={innerHtml} />;
}
