import { toText } from "hast-util-to-text";
import type { CSSProperties, MouseEvent, ReactNode } from "react";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { Components } from "react-markdown";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { writeClipboard } from "./copy-text.web";
import type { HastNode } from "./table-utils";
import "./markdown.web.css";
import "./markdown-table.css";
import { droppedTableHtmlText } from "@rakazo/contracts";
import { remarkCjkLinks } from "@rakazo/core/markdown";
import { cssVariableName, pageIconBars } from "@rakazo/ui-tokens";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@rakazo/ui-web";
import { CheckIcon, CopyIcon, GlobeIcon, ImageIcon } from "./icons";
import type { ChatMarkdownProps } from "./markdown";
import {
  closeUnterminatedFence,
  compactInlineCodeSpacing,
  inlineMarkdownImageSrc,
  LinkFaviconsPausedContext,
  linkFaviconOrigin,
  linkLabel,
  markdownLinkDisplayParts,
  markdownLinkRequiresConfirmation,
  markdownPageId,
  markRemoteImageLoaded,
  plainTextLinkParts,
  RemoteImagesContext,
  remarkCjkEmphasis,
  remoteImageRenders,
  remoteMarkdownImage,
  sanitizeMarkdownUrl,
  useLinkFavicon,
} from "./markdown";
import { useMarkdownLinkCopy } from "./markdown-link-prompt";
import { MarkdownTable, MarkdownTableSourceContext } from "./markdown-table";
import { isMermaidFence, mermaidSvgImage } from "./mermaid";
import { useMermaidSvg } from "./mermaid.web";
import { PAGE_ICON } from "./page-icon";

function preserveSkippedTableText() {
  return (tree: HastNode) => {
    const walk = (node: HastNode, inTableCell = false) => {
      const insideCell = inTableCell || node.tagName === "th" || node.tagName === "td";
      if (!node.children) return;
      node.children = node.children.flatMap((child) => {
        if (insideCell && child.type === "raw") {
          const value = droppedTableHtmlText(child.value ?? "");
          return value === null ? child : { type: "text", value };
        }
        walk(child, insideCell);
        return child;
      });
    };
    walk(tree);
  };
}

function normalizeInlineCodeSpacing() {
  return (tree: HastNode) => {
    const walk = (node: HastNode) => {
      if (!node.children || node.tagName === "pre") return;
      compactInlineCodeSpacing(node.children, (child) => child.tagName === "code", "value");
      node.children.forEach(walk);
    };
    walk(tree);
  };
}

function localPathLinksAsCode() {
  return (tree: HastNode) => {
    const walk = (node: HastNode) => {
      if (node.tagName === "a") {
        const href = node.properties?.href;
        if (
          typeof href === "string" &&
          /^(?:file:\/|\/(?!\/)|~\/|\.\.?\/|[a-z]:[\\/])/i.test(href)
        ) {
          node.tagName = "code";
          node.properties = {};
        }
      }
      node.children?.forEach(walk);
    };
    walk(tree);
  };
}

const markdownOptions = {
  remarkPlugins: [remarkGfm, remarkCjkLinks, remarkCjkEmphasis],
  rehypePlugins: [preserveSkippedTableText, normalizeInlineCodeSpacing],
  skipHtml: true,
  // Images own their source policy; links receive the same safe destination as the UI.
  urlTransform: (url: string, key: string) =>
    key === "src" || markdownPageId(url) ? url : (sanitizeMarkdownUrl(url, true) ?? ""),
};

const localPathMarkdownOptions = {
  ...markdownOptions,
  rehypePlugins: [preserveSkippedTableText, localPathLinksAsCode, normalizeInlineCodeSpacing],
};

/** Read this renderer's content without mounting components or loading remote resources. */
export function visibleWebTextFromMarkdown(source: string): string {
  let tree: Parameters<typeof toText>[0] | undefined;
  function capture() {
    return (root: Parameters<typeof toText>[0]) => {
      tree = root;
    };
  }
  // Markdown is synchronous. Its post-processing mutates this same tree with skipHtml and
  // urlTransform after rehype plugins run; read it only after the call has returned.
  ReactMarkdown({
    ...markdownOptions,
    children: source,
    rehypePlugins: [...markdownOptions.rehypePlugins, capture],
  });
  if (!tree) return "";
  function project(node: MarkdownHast, enclosingLink: EnclosingLink = false): MarkdownHast {
    if (node.tagName === "input" && node.properties?.type === "checkbox")
      return { type: "text", value: node.properties.checked ? "[x]" : "[ ]" };
    if (node.tagName === "img") {
      const src = hastString(node.properties?.src) ?? "";
      const alt = hastString(node.properties?.alt) ?? "";
      const remote = remoteMarkdownImage(src);
      const text = inlineMarkdownImageSrc(src)
        ? alt
        : remote && enclosingLink === false
          ? alt.trim()
            ? alt
            : remote.host
          : alt || remote?.host || src;
      return { type: "text", value: text };
    }
    if (node.tagName === "a") {
      const href = hastString(node.properties?.href);
      const image = href ? soleRemoteImage(node) : undefined;
      if (image) {
        return {
          type: "text",
          value: [image.alt?.trim() ? image.alt : image.host, linkHost(href ?? "")].join(" "),
        };
      }
      const text = hastText(node);
      if (href && linkFaviconOrigin(href) && !hastHasImage(node) && text !== undefined)
        return { type: "text", value: linkLabel(text, href) };
      return {
        ...node,
        children: node.children?.map((child) => project(child, href ? "open" : "rejected")),
      };
    }
    if (
      node.tagName === "ol" &&
      !(
        Array.isArray(node.properties?.className) &&
        node.properties.className.includes("contains-task-list")
      )
    ) {
      const start = Number(node.properties?.start ?? 1);
      let index = 0;
      return {
        ...node,
        children: node.children?.map((child) => {
          const item = project(child, enclosingLink);
          if (child.tagName !== "li") return item;
          const number = (Number.isFinite(start) ? start : 1) + index++;
          return {
            ...item,
            children: [{ type: "text", value: `${number}. ` }, ...(item.children ?? [])],
          };
        }),
      };
    }
    return { ...node, children: node.children?.map((child) => project(child, enclosingLink)) };
  }
  return toText(project(tree) as Parameters<typeof toText>[0]);
}

const defaultBlockLabels = {
  copyCode: "Copy code",
  copyDiagramSource: "Copy diagram source",
  copied: "Copied",
  copyFailed: "Copy failed",
  showSource: "Show source",
  showDiagram: "Show diagram",
};
const MarkdownBlockLabelsContext = createContext(defaultBlockLabels);

function CopyButton({ read, diagram }: { read: () => string; diagram: boolean }) {
  const labels = useContext(MarkdownBlockLabelsContext);
  const label = diagram ? labels.copyDiagramSource : labels.copyCode;
  const resetTimerRef = useRef<number | undefined>(undefined);
  const mounted = useRef(true);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      window.clearTimeout(resetTimerRef.current);
    };
  }, []);

  const handleCopy = useCallback(() => {
    void writeClipboard(read(), () => mounted.current).then((ok) => {
      if (!mounted.current) return;
      setCopied(ok);
      setCopyFailed(!ok);
      window.clearTimeout(resetTimerRef.current);
      resetTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        setCopyFailed(false);
      }, 1500);
    });
  }, [read]);

  return (
    <>
      <button
        type="button"
        className="rk-chat-markdown-copy"
        onClick={handleCopy}
        aria-label={copied ? labels.copied : label}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </button>
      <span role="status">{copyFailed ? labels.copyFailed : ""}</span>
    </>
  );
}

function CodeBlock({
  source,
  fileName,
  diff,
  ...props
}: React.ComponentPropsWithoutRef<"pre"> & {
  source?: string;
  fileName?: string;
  diff?: { added: number; removed: number };
}) {
  const preRef = useRef<HTMLPreElement>(null);
  const readCode = useCallback(() => source ?? preRef.current?.textContent ?? "", [source]);
  return (
    <div
      className={
        source === undefined
          ? "rk-chat-markdown-pre-wrap"
          : "rk-chat-markdown-pre-wrap rk-chat-markdown-diagram-wrap"
      }
    >
      {fileName || diff ? (
        <div className="rk-chat-markdown-code-header">
          <span dir="auto">{fileName}</span>
          {diff ? (
            <span className="rk-chat-markdown-code-diff" dir="ltr">
              <span className="rk-chat-markdown-code-added">+{diff.added}</span>
              <span className="rk-chat-markdown-code-removed">−{diff.removed}</span>
            </span>
          ) : null}
        </div>
      ) : null}
      <pre {...props} ref={preRef} />
      <CopyButton read={readCode} diagram={source !== undefined} />
    </div>
  );
}

// The original stream, before display-only closing fences are added.
const StreamingSourceContext = createContext<string | undefined>(undefined);

function mermaidFenceSource(node: MarkdownHast | undefined): string | undefined {
  const code = node?.children?.find((child) => child.tagName === "code");
  const classNames = code?.properties?.className;
  const language = Array.isArray(classNames)
    ? classNames.find((name) => typeof name === "string" && name.startsWith("language-"))
    : undefined;
  if (typeof language !== "string" || !isMermaidFence(language.slice("language-".length))) {
    return undefined;
  }
  const source = (code?.children ?? []).map((child) => child.value ?? "").join("");
  return source.trim() ? source : undefined;
}

function MermaidDiagram({ source, fallback }: { source: string; fallback: ReactNode }) {
  const labels = useContext(MarkdownBlockLabelsContext);
  const svg = useMermaidSvg(source);
  const [showSource, setShowSource] = useState(false);
  const readSource = useCallback(() => source, [source]);
  const image = useMemo(() => (svg ? mermaidSvgImage(svg) : undefined), [svg]);
  if (!image) return fallback;
  return (
    <div className="rk-chat-markdown-pre-wrap rk-chat-markdown-diagram-wrap">
      {showSource ? (
        <pre>
          <code className="language-mermaid">{source}</code>
        </pre>
      ) : (
        <figure className="rk-chat-markdown-diagram" data-testid="chat-diagram">
          {/* biome-ignore lint/a11y/noNoninteractiveTabindex: the scrollable diagram must be keyboard-focusable. */}
          <section className="rk-chat-markdown-diagram-scroll" aria-label={image.alt} tabIndex={0}>
            <img
              src={image.src}
              width={image.width}
              height={image.height}
              alt={image.alt}
              style={{ "--rk-diagram-width": `${image.width}px` } as CSSProperties}
            />
          </section>
        </figure>
      )}
      <button
        type="button"
        className="rk-chat-markdown-diagram-source"
        onClick={() => setShowSource((shown) => !shown)}
      >
        {showSource ? labels.showDiagram : labels.showSource}
      </button>
      <CopyButton read={readSource} diagram />
    </div>
  );
}

function MarkdownPre({
  node,
  ...props
}: React.ComponentPropsWithoutRef<"pre"> & { node?: MarkdownHast }) {
  const streamingSource = useContext(StreamingSourceContext);
  const source = mermaidFenceSource(node);
  if (source === undefined) {
    const code = node?.children?.find((child) => child.tagName === "code");
    const meta = code?.data?.meta;
    const language = code?.properties?.className;
    const lines =
      Array.isArray(language) && language.includes("language-diff")
        ? (hastText(code) ?? "").split("\n")
        : undefined;
    const path = lines
      ?.find((line) => line.startsWith("+++ b/"))
      ?.slice(6)
      .split("\t")[0];
    const fileName = typeof meta === "string" ? meta.trim() || path : path;
    const diff = lines
      ? {
          added: lines.filter((line) => /^\+(?!\+\+)/.test(line)).length,
          removed: lines.filter((line) => /^-(?!--)/.test(line)).length,
        }
      : undefined;
    return <CodeBlock {...props} fileName={fileName} diff={diff} />;
  }
  const fallback = <CodeBlock {...props} source={source} />;
  if (streamingSource !== undefined) {
    const start = node?.position?.start?.offset;
    const end = node?.position?.end?.offset;
    const fence = start === undefined ? "" : streamingSource.slice(start, end);
    const opening = fence.match(/^(`{3,}|~{3,})/);
    const lastLine = fence.slice(fence.lastIndexOf("\n") + 1);
    const closing = lastLine.match(/^(?:[ \t]*>[ \t]?)*[ \t]*(`{3,}|~{3,})[ \t]*$/);
    if (
      !fence.includes("\n") ||
      !opening?.[1] ||
      !closing?.[1] ||
      opening[1][0] !== closing[1][0] ||
      closing[1].length < opening[1].length
    )
      return fallback;
  }
  return <MermaidDiagram key={source} source={source} fallback={fallback} />;
}

type EnclosingLink = false | "open" | "rejected";

const InsideLinkContext = createContext<EnclosingLink>(false);

const ConfirmLinkContext = createContext<(url: string, trigger: HTMLAnchorElement) => void>(
  () => undefined,
);

function pageOrigin() {
  if (typeof window === "undefined") return null;
  const origin = window.location.origin;
  return origin && origin !== "null" ? origin : null;
}

function holdExternalLink(
  event: MouseEvent<HTMLAnchorElement>,
  request: (url: string, trigger: HTMLAnchorElement) => void,
) {
  if (event.button !== 0 && event.button !== 1) return;
  const destination = event.currentTarget.href;
  if (!destination || !markdownLinkRequiresConfirmation(destination, pageOrigin())) return;
  event.preventDefault();
  request(destination, event.currentTarget);
}

function ExternalLinkUrl({ url }: { url: string }) {
  const parts = markdownLinkDisplayParts(url);
  if (!parts) return url;
  return (
    <>
      {parts.before}
      <strong className="font-semibold">{parts.host}</strong>
      {parts.after}
    </>
  );
}

function ExternalLinkAlert({
  url,
  trigger,
  onDismiss,
}: {
  url: string;
  trigger: HTMLElement | null;
  onDismiss: () => void;
}) {
  const copy = useMarkdownLinkCopy();
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
    >
      <AlertDialogContent
        className="sm:max-w-md"
        finalFocus={() =>
          trigger?.isConnected && (!(trigger instanceof HTMLAnchorElement) || trigger.href === url)
            ? trigger
            : false
        }
      >
        <AlertDialogHeader className="place-items-start text-left">
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          <AlertDialogDescription className="break-all text-left text-foreground">
            <ExternalLinkUrl url={url} />
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{copy.cancel}</AlertDialogCancel>
          <AlertDialogAction
            onClick={() => {
              window.open(url, "_blank", "noopener,noreferrer");
              onDismiss();
            }}
          >
            {copy.open}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function useExternalLinkConfirm() {
  const [target, setTarget] = useState<{ url: string; trigger: HTMLElement | null } | null>(null);
  const request = useCallback(
    (
      url: string,
      trigger: HTMLElement | null = document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null,
    ) => {
      setTarget({ url, trigger });
    },
    [],
  );
  const dialog = target ? (
    <ExternalLinkAlert {...target} onDismiss={() => setTarget(null)} />
  ) : null;
  return { request, dialog };
}

function ConfirmableAnchor({ href, ...props }: React.ComponentPropsWithoutRef<"a">) {
  const request = useContext(ConfirmLinkContext);
  const openLink = useContext(ChatLinkOpenerContext);
  return (
    <a
      {...props}
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      onClick={(event) => {
        if (
          event.button === 0 &&
          !event.defaultPrevented &&
          !event.metaKey &&
          !event.ctrlKey &&
          !event.shiftKey &&
          !event.altKey &&
          href &&
          openLink?.(href)
        ) {
          event.preventDefault();
          return;
        }
        holdExternalLink(event, request);
      }}
      onAuxClick={(event) => holdExternalLink(event, request)}
    />
  );
}

const ChatLinkOpenerContext = createContext<((href: string) => boolean) | undefined>(undefined);
export const ChatLinkOpenerProvider = ChatLinkOpenerContext.Provider;

type MarkdownHast = {
  type?: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  data?: { meta?: unknown };
  children?: MarkdownHast[];
  position?: { start?: { offset?: number }; end?: { offset?: number } };
};

function hastString(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function linkHost(href: string): string {
  try {
    return new URL(href).host || href;
  } catch {
    return href;
  }
}

function soleRemoteImage(node: MarkdownHast | undefined):
  | {
      href: string;
      host: string;
      alt?: string;
      title?: string;
    }
  | undefined {
  const parts = (node?.children ?? []).filter((child) => {
    if (child.type === "text") return Boolean(child.value?.trim());
    return child.type === "element";
  });
  const only = parts.length === 1 ? parts[0] : undefined;
  if (only?.tagName !== "img") return undefined;
  const remote = remoteMarkdownImage(hastString(only.properties?.src) ?? "");
  if (!remote) return undefined;
  return {
    ...remote,
    alt: hastString(only.properties?.alt),
    title: hastString(only.properties?.title),
  };
}

function RemoteImageButton({
  image,
  alt,
  title,
  onLoad,
}: {
  image: { href: string; host: string };
  alt?: string;
  title?: string;
  onLoad: () => void;
}) {
  return (
    <button
      type="button"
      className="rk-chat-markdown-image"
      title={title}
      onClick={() => {
        markRemoteImageLoaded(image.href);
        onLoad();
      }}
    >
      <ImageIcon />
      {alt ? <span>{alt}</span> : null}
      <span className="rk-chat-markdown-image-host">{image.host}</span>
    </button>
  );
}

function MarkdownImage({ src = "", alt, title }: { src?: string; alt?: string; title?: string }) {
  const enclosingLink = useContext(InsideLinkContext);
  const loadRemote = useContext(RemoteImagesContext);
  const remote = remoteMarkdownImage(src);
  // Bumping this redraws after a tap. Whether the image shows is read from the current URL.
  const [, setRevision] = useState(0);
  const rejectedLink = enclosingLink === "rejected";
  if (inlineMarkdownImageSrc(src)) {
    return <img src={src} alt={alt ?? ""} title={title} loading="lazy" />;
  }
  if (remote && remoteImageRenders(remote.href, loadRemote, rejectedLink)) {
    return (
      <img
        src={remote.href}
        alt={alt ?? ""}
        title={title}
        loading="lazy"
        referrerPolicy="no-referrer"
      />
    );
  }
  if (!remote || enclosingLink !== false) return alt || remote?.host || src;
  return (
    <RemoteImageButton
      image={remote}
      alt={alt}
      title={title}
      onLoad={() => setRevision((revision) => revision + 1)}
    />
  );
}

function LinkedRemoteImage({
  href,
  image,
  alt,
  title,
}: {
  href: string;
  image: { href: string; host: string };
  alt?: string;
  title?: string;
}) {
  const loadRemote = useContext(RemoteImagesContext);
  const [, setRevision] = useState(0);
  if (remoteImageRenders(image.href, loadRemote, false)) {
    return (
      <ConfirmableAnchor href={href}>
        <img
          src={image.href}
          alt={alt ?? ""}
          title={title}
          loading="lazy"
          referrerPolicy="no-referrer"
        />
      </ConfirmableAnchor>
    );
  }
  return (
    <span className="rk-chat-markdown-linked-image">
      <RemoteImageButton
        image={image}
        alt={alt}
        title={title}
        onLoad={() => setRevision((revision) => revision + 1)}
      />
      <ConfirmableAnchor href={href}>{linkHost(href)}</ConfirmableAnchor>
    </span>
  );
}

/** The label when it is plain text, the only kind that can be a bare URL. */
function hastText(node: MarkdownHast | undefined): string | undefined {
  const children = node?.children ?? [];
  if (!children.every((child) => child.type === "text")) return undefined;
  return children.map((child) => child.value ?? "").join("");
}

function hastHasImage(node: MarkdownHast | undefined): boolean {
  return (node?.children ?? []).some((child) => child.tagName === "img" || hastHasImage(child));
}

function LinkFavicon({ href }: { href: string }) {
  const { icon, unusable } = useLinkFavicon(href);
  return (
    <span
      aria-hidden="true"
      className={icon ? "rk-chat-link-tile rk-chat-link-tile-icon" : "rk-chat-link-tile"}
    >
      {icon ? (
        <img
          src={icon}
          alt=""
          draggable={false}
          onLoad={(event) => {
            // A 1×1 image is a tracking pixel, not an icon.
            const image = event.currentTarget;
            if (image.naturalWidth <= 1 || image.naturalHeight <= 1) unusable();
          }}
          onError={unusable}
        />
      ) : (
        <GlobeIcon />
      )}
    </span>
  );
}

/** A link to a website, drawn with its site icon before the label. */
function WebsiteLink({
  href,
  children,
  ...props
}: React.ComponentPropsWithoutRef<"a"> & { href: string; children: ReactNode }) {
  return (
    <ConfirmableAnchor {...props} href={href} className="rk-chat-link">
      <LinkFavicon href={href} />
      {/* bdi: direction characters in a label cannot reorder the text around the link. */}
      <bdi className="rk-chat-link-label">{children}</bdi>
    </ConfirmableAnchor>
  );
}

function MarkdownAnchor({
  node,
  ...props
}: React.ComponentPropsWithoutRef<"a"> & { node?: MarkdownHast }) {
  const loadRemote = useContext(RemoteImagesContext);
  const openPage = useContext(PageChipsContext);
  const href = typeof props.href === "string" ? props.href : "";
  const pageId = markdownPageId(href);
  if (pageId)
    return (
      <PageChip pageId={pageId} openPage={openPage}>
        {props.children}
      </PageChip>
    );
  const image = href ? soleRemoteImage(node) : undefined;
  if (image && !remoteImageRenders(image.href, loadRemote, false)) {
    return <LinkedRemoteImage href={href} image={image} alt={image.alt} title={image.title} />;
  }
  // urlTransform blanks unsafe URLs. Keep their text without a link that opens the app again.
  const opens = Boolean(props.href);
  const text = hastText(node);
  const link =
    opens && linkFaviconOrigin(href) && !hastHasImage(node) ? (
      <WebsiteLink {...props} href={href}>
        {text === undefined ? props.children : linkLabel(text, href)}
      </WebsiteLink>
    ) : opens ? (
      <ConfirmableAnchor {...props} />
    ) : (
      <span>{props.children}</span>
    );
  return (
    <InsideLinkContext.Provider value={opens ? "open" : "rejected"}>
      {link}
    </InsideLinkContext.Provider>
  );
}

function PageChip({
  pageId,
  openPage,
  children,
}: {
  pageId: string;
  openPage: ((pageId: string) => void) | undefined;
  children: ReactNode;
}) {
  return openPage ? (
    <button type="button" className="rk-chat-page-chip" onClick={() => openPage(pageId)}>
      <PageIcon className="rk-chat-page-chip-icon" />
      <span className="rk-chat-page-chip-title">{children}</span>
    </button>
  ) : (
    <span>{children}</span>
  );
}

const PageChipsContext = createContext<((pageId: string) => void) | undefined>(undefined);

/** The page icon (see `PAGE_ICON`), sized by its container. */
export function PageIcon({ className }: { className?: string }) {
  const { width: w, height: h, radius: r, foldX, foldY } = PAGE_ICON;
  return (
    <svg aria-hidden="true" viewBox={`0 0 ${w} ${h}`} className={className}>
      <path
        d={`M${r} 0.25H${foldX}L${w - 0.25} ${foldY}V${h - r}A${r - 0.25} ${r - 0.25} 0 0 1 ${w - r} ${h - 0.25}H${r}A${r - 0.25} ${r - 0.25} 0 0 1 0.25 ${h - r}V${r}A${r - 0.25} ${r - 0.25} 0 0 1 ${r} 0.25Z`}
        fill="var(--page-icon-sheet)"
        stroke="var(--page-icon-edge)"
        strokeWidth="0.5"
      />
      <path
        d={`M${foldX} 0.25L${w - 0.25} ${foldY}H${foldX + 2}A2 2 0 0 1 ${foldX} ${foldY - 2}Z`}
        fill="var(--page-icon-fold)"
      />
      {PAGE_ICON.lines.map((line) => (
        <rect
          key={line.y}
          x={line.x}
          y={line.y}
          width={line.width}
          height={line.height}
          rx={line.height / 2}
          fill={`var(${cssVariableName(line.token)})`}
        />
      ))}
      {PAGE_ICON.bars.map((bar, index) => (
        <rect
          key={bar.x}
          x={bar.x}
          y={bar.y}
          width={PAGE_ICON.barWidth}
          height={bar.height}
          rx={PAGE_ICON.barWidth / 2}
          fill={pageIconBars[index]}
        />
      ))}
    </svg>
  );
}

const components: Components = {
  a: MarkdownAnchor,
  img({ node: _node, src, alt, title }) {
    return (
      <MarkdownImage src={typeof src === "string" ? src : undefined} alt={alt} title={title} />
    );
  },
  pre: MarkdownPre,
  table({ node, children, ...props }) {
    return (
      <MarkdownTable node={node} tableProps={props}>
        {children}
      </MarkdownTable>
    );
  },
};

export function LinkifiedText({
  children,
  onOpenPage,
}: {
  children: string;
  onOpenPage?: (pageId: string) => void;
}) {
  const { request, dialog } = useExternalLinkConfirm();
  const parts = onOpenPage ? plainTextLinkParts(children, true) : plainTextLinkParts(children);
  return (
    <ConfirmLinkContext.Provider value={request}>
      {parts.map((part, index) =>
        part.type === "text" ? (
          part.value
        ) : part.type === "page" ? (
          <PageChip key={index} pageId={part.pageId} openPage={onOpenPage}>
            {part.value}
          </PageChip>
        ) : linkFaviconOrigin(part.href) ? (
          <WebsiteLink key={index} href={part.href}>
            {linkLabel(part.value, part.href)}
          </WebsiteLink>
        ) : (
          <ConfirmableAnchor key={index} href={part.href} className="text-link underline">
            {part.value}
          </ConfirmableAnchor>
        ),
      )}
      {dialog}
    </ConfirmLinkContext.Provider>
  );
}

export const ChatMarkdown = memo(function ChatMarkdown({
  children,
  streaming = false,
  onOpenPage,
  localPathsAsCode = false,
  blockLabels = defaultBlockLabels,
}: ChatMarkdownProps & { localPathsAsCode?: boolean; blockLabels?: typeof defaultBlockLabels }) {
  const { request, dialog } = useExternalLinkConfirm();
  const source = streaming ? closeUnterminatedFence(children) : children;

  return (
    <ConfirmLinkContext.Provider value={request}>
      <PageChipsContext.Provider value={onOpenPage}>
        <div
          className={streaming ? "rk-chat-markdown rk-chat-markdown-streaming" : "rk-chat-markdown"}
        >
          <LinkFaviconsPausedContext.Provider value={streaming}>
            <StreamingSourceContext.Provider value={streaming ? children : undefined}>
              <MarkdownTableSourceContext.Provider value={source}>
                <MarkdownBlockLabelsContext.Provider value={blockLabels}>
                  <ReactMarkdown
                    {...(localPathsAsCode ? localPathMarkdownOptions : markdownOptions)}
                    components={components}
                  >
                    {source}
                  </ReactMarkdown>
                </MarkdownBlockLabelsContext.Provider>
              </MarkdownTableSourceContext.Provider>
            </StreamingSourceContext.Provider>
          </LinkFaviconsPausedContext.Provider>
          {streaming ? <span aria-hidden="true" className="rk-chat-markdown-cursor" /> : null}
        </div>
      </PageChipsContext.Provider>
      {dialog}
    </ConfirmLinkContext.Provider>
  );
});

export type { ChatMarkdownProps, LinkFavicons } from "./markdown";
export { LinkFaviconsContext, RemoteImagesContext } from "./markdown";

export { MarkdownLinkPromptProvider } from "./markdown-link-prompt";

/** Opens page links through the same confirmation as links in chat. */
export function useExternalLinkOpener(): { open: (url: string) => void; dialog: ReactNode } {
  const { request, dialog } = useExternalLinkConfirm();
  const open = useCallback(
    (raw: string) => {
      const url = sanitizeMarkdownUrl(raw);
      if (!url) return;
      if (markdownLinkRequiresConfirmation(url, pageOrigin()))
        request(url, document.activeElement instanceof HTMLElement ? document.activeElement : null);
      else window.open(url, "_blank", "noopener,noreferrer");
    },
    [request],
  );
  return { open, dialog };
}
