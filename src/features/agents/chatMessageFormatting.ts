import { fromMarkdown } from "mdast-util-from-markdown";
import { mathFromMarkdown } from "mdast-util-math";
import { math } from "micromark-extension-math";
import { normalizeMathDelimiters } from "./chatMathDelimiters.js";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTaskListItemFromMarkdown } from "mdast-util-gfm-task-list-item";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";
import type { Nodes } from "mdast";
import { splitMessageLinks } from "./chatMessageLinks.js";
import { localImageSource, resolveLocalPath } from "../../shared/localImages.js";

type TextPart =
  | { kind: "text"; start: number; end: number }
  | { kind: "syntax"; start: number; end: number };
type ContainerPart = {
  kind:
    | "math"
    | "strong"
    | "emphasis"
    | "code"
    | "paragraph"
    | "heading"
    | "blockquote"
    | "list"
    | "listItem"
    | "codeBlock"
    | "table"
    | "tableRow"
    | "tableCell"
    | "break";
  start: number;
  end: number;
  href?: string;
  alt?: string;
  title?: string;
  depth?: 1 | 2 | 3 | 4 | 5 | 6;
  ordered?: boolean;
  listStart?: number;
  checked?: boolean | null;
  language?: string;
  value?: string;
  header?: boolean;
  display?: boolean;
  align?: "left" | "right" | "center" | null;
  children: Array<MessagePart>;
};
type FormattedPart =
  | ContainerPart
  | (Omit<ContainerPart, "kind"> & { kind: "link" | "image"; href: string });
export type MessagePart = TextPart | FormattedPart;

function webDestination(value: string) {
  const href = value.startsWith("www.") ? `https://${value}` : value;
  try {
    const url = new URL(href);
    return url.protocol === "http:" || url.protocol === "https:" ? href : undefined;
  } catch {
    return undefined;
  }
}

const literal = (start: number, end: number): TextPart => ({ kind: "text", start, end });
const syntax = (start: number, end: number): TextPart => ({ kind: "syntax", start, end });

// Every leaf covers an original source range, including non-visible syntax.
// Capture container prefixes from the parser rather than guessing with regexes:
// nested quotes/lists, lazy continuation lines and tabs all retain raw offsets.
export function formatMessageText(text: string, cwd?: string): Array<MessagePart> {
  const prefixes: Array<{ start: number; end: number }> = [];
  const fences: Array<{ start: number; end: number }> = [];
  const tree = fromMarkdown(normalizeMathDelimiters(text), {
    extensions: [gfmTable(), gfmTaskListItem(), math()],
    mdastExtensions: [
      mathFromMarkdown(),
      gfmTableFromMarkdown(),
      gfmTaskListItemFromMarkdown(),
      {
        beforeEnter(token) {
          const range = { start: token.start.offset, end: token.end.offset };
          if (
            ["blockQuotePrefix", "listItemPrefix", "listItemIndent", "linePrefix"].includes(
              token.type,
            )
          ) {
            prefixes.push(range);
          }
          if (token.type === "codeFencedFence") {
            fences.push(range);
          }
        },
      },
    ],
  });

  function sourceText(start: number, end: number, autolink = false): Array<MessagePart> {
    const parts: Array<MessagePart> = [];
    let offset = start;
    for (const prefix of prefixes) {
      if (prefix.end <= offset || prefix.start >= end) {
        continue;
      }
      if (prefix.start > offset) {
        parts.push(
          ...(autolink ? textParts(offset, prefix.start) : [literal(offset, prefix.start)]),
        );
      }
      const next = Math.min(end, prefix.end);
      parts.push(syntax(Math.max(offset, prefix.start), next));
      offset = next;
    }
    if (offset < end) {
      parts.push(...(autolink ? textParts(offset, end) : [literal(offset, end)]));
    }
    return parts;
  }

  function bareLinks(start: number, end: number): Array<MessagePart> {
    let offset = start;
    return splitMessageLinks(text.slice(start, end)).map((part) => {
      const length = typeof part === "string" ? part.length : part.text.length;
      const content = literal(offset, offset + length);
      offset += length;
      return typeof part === "string" || !webDestination(part.href)
        ? content
        : { ...content, kind: "link", href: part.href, children: [content] };
    });
  }

  function textParts(start: number, end: number): Array<MessagePart> {
    const parts: Array<MessagePart> = [];
    let offset = start;
    // Recognize only complete standalone wiki syntax in prose, not Markdown
    // destinations/code. Local targets use the same path checks as images.
    for (const match of text.slice(start, end).matchAll(/!?\[\[([^\]\n]+)\]\]/g)) {
      const matchStart = start + match.index;
      const matchEnd = matchStart + match[0].length;
      parts.push(...bareLinks(offset, matchStart));
      const separator = match[1].indexOf("|");
      const target = separator === -1 ? match[1] : match[1].slice(0, separator);
      const backslashes = /\\+$/.exec(text.slice(start, matchStart))?.[0].length ?? 0;
      const embed = match[0].startsWith("!");
      const webHref = webDestination(target);
      const path = webHref ? undefined : resolveLocalPath(target, cwd);
      const fileHref = path
        ? `file://${path.split("/").map(encodeURIComponent).join("/")}`
        : undefined;
      const href =
        backslashes % 2 !== 0
          ? undefined
          : embed
            ? (webHref ?? localImageSource(target, cwd))
            : (webHref ?? fileHref);
      const labelStart = matchStart + (embed ? 3 : 2) + (separator === -1 ? 0 : separator + 1);
      const labelEnd = matchEnd - 2;
      // Wiki embeds support the existing raster formats, not SVG or other
      // document types. The backend still validates the actual local bytes.
      const raster = /\.(?:png|jpe?g|gif|webp)$/i.test(
        webHref ? new URL(webHref).pathname : (path ?? ""),
      );
      if (href && labelStart < labelEnd && (!embed || raster)) {
        parts.push(
          embed
            ? {
                kind: "image",
                start: matchStart,
                end: matchEnd,
                href,
                alt: text.slice(labelStart, labelEnd),
                children: [syntax(matchStart, matchEnd)],
              }
            : {
                kind: "link",
                start: matchStart,
                end: matchEnd,
                href,
                children: [
                  syntax(matchStart, labelStart),
                  literal(labelStart, labelEnd),
                  syntax(labelEnd, matchEnd),
                ],
              },
        );
      } else {
        parts.push(literal(matchStart, matchEnd));
      }
      offset = matchEnd;
    }
    parts.push(...bareLinks(offset, end));
    return parts;
  }

  // UL/OL/TR/TABLE cannot contain syntax spans directly. Place their separators
  // inside the adjacent LI/TD, preserving source order and valid HTML nesting.
  function insertSyntax(part: MessagePart, gap: TextPart, before: boolean) {
    if (!("children" in part)) {
      return;
    }
    if (part.kind === "tableRow") {
      const cell = before ? part.children[0] : part.children.at(-1);
      if (cell) {
        insertSyntax(cell, gap, before);
      }
    } else if (before) {
      part.children.unshift(gap);
    } else {
      part.children.push(gap);
    }
  }

  function children(
    nodes: Array<Nodes>,
    start: number,
    end: number,
    autolink = true,
    gaps: "text" | "syntax" | "inside" = "text",
  ): Array<MessagePart> {
    const parts: Array<MessagePart> = [];
    let offset = start;
    for (const node of nodes) {
      const nodeStart = node.position?.start.offset;
      const nodeEnd = node.position?.end.offset;
      if (nodeStart === undefined || nodeEnd === undefined) {
        continue;
      }
      const formatted = format(node, nodeStart, nodeEnd, autolink);
      if (nodeStart > offset) {
        const gap = gaps === "text" ? literal(offset, nodeStart) : syntax(offset, nodeStart);
        if (gaps === "inside" && formatted[0]) {
          insertSyntax(formatted[0], gap, true);
        } else {
          parts.push(gap);
        }
      }
      parts.push(...formatted);
      offset = nodeEnd;
    }
    if (offset < end) {
      const gap = gaps === "text" ? literal(offset, end) : syntax(offset, end);
      const lastPart = parts.at(-1);
      if (gaps === "inside" && lastPart) {
        insertSyntax(lastPart, gap, false);
      } else {
        parts.push(gap);
      }
    }
    return parts;
  }

  function format(node: Nodes, start: number, end: number, autolink: boolean): Array<MessagePart> {
    if (node.type === "text") {
      return sourceText(start, end, autolink);
    }
    if (node.type === "math" || node.type === "inlineMath") {
      // Dollar flow fences are allowed to run to EOF by Markdown, but a live
      // response should stay literal until its closing delimiter arrives.
      if (node.type === "math" && text.startsWith("$$", start)) {
        const source = text.slice(start, end);
        const opening = /^\$+/.exec(source)?.[0];
        if (!opening) {
          return [literal(start, end)];
        }
        const closing = /(?:\r?\n)[\t ]*(\$+)[\t ]*$/.exec(source)?.[1];
        if (!closing || closing.length < opening.length) {
          return [literal(start, end)];
        }
      }
      return [
        {
          kind: "math",
          start,
          end,
          value: node.value,
          display:
            node.type === "math" ||
            text.startsWith(String.raw`\[`, start) ||
            text.startsWith("$$", start),
          children: [literal(start, end)],
        },
      ];
    }
    if (node.type === "code") {
      const nodeFences = fences.filter((fence) => fence.start >= start && fence.end <= end);
      let contentStart = start;
      let contentEnd = end;
      if (nodeFences.length) {
        const openingEol = /\r\n|\r|\n/.exec(text.slice(nodeFences[0].end, end));
        contentStart = openingEol
          ? nodeFences[0].end + openingEol.index + openingEol[0].length
          : end;
        if (nodeFences.length > 1) {
          const closingLine =
            Math.max(
              text.lastIndexOf("\n", nodeFences[1].start - 1),
              text.lastIndexOf("\r", nodeFences[1].start - 1),
            ) + 1;
          contentEnd = Math.max(contentStart, closingLine);
        }
        // CommonMark removes one terminal line ending even for an open fence.
        const trailingEol = /(?:\r\n|\r|\n)$/.exec(text.slice(contentStart, contentEnd));
        if (trailingEol) {
          contentEnd -= trailingEol[0].length;
        }
      }
      return [
        {
          kind: "codeBlock",
          start,
          end,
          value: node.value,
          language: node.lang ?? undefined,
          children: [
            syntax(start, contentStart),
            ...sourceText(contentStart, contentEnd),
            syntax(contentEnd, end),
          ],
        },
      ];
    }
    if (node.type === "break") {
      return [{ kind: "break", start, end, children: [syntax(start, end)] }];
    }
    if (
      node.type === "paragraph" ||
      node.type === "heading" ||
      node.type === "blockquote" ||
      node.type === "list" ||
      node.type === "listItem" ||
      node.type === "table" ||
      node.type === "tableRow" ||
      node.type === "tableCell"
    ) {
      const part: FormattedPart = {
        kind: node.type,
        start,
        end,
        children: children(
          node.children,
          start,
          end,
          autolink,
          ["list", "table", "tableRow"].includes(node.type) ? "inside" : "syntax",
        ),
      };
      if (node.type === "heading") {
        part.depth = node.depth;
      }
      if (node.type === "list") {
        part.ordered = node.ordered ?? false;
        part.listStart = node.start ?? undefined;
      }
      if (node.type === "listItem") {
        part.checked = node.checked;
      }
      if (node.type === "table") {
        part.children.forEach((row, rowIndex) => {
          if (!("children" in row)) {
            return;
          }
          row.children.forEach((cell, column) => {
            if (!("children" in cell)) {
              return;
            }
            cell.header = rowIndex === 0;
            cell.align = node.align?.[column];
          });
        });
      }
      return [part];
    }
    if (node.type === "image") {
      const href = webDestination(node.url) ?? localImageSource(node.url, cwd);
      if (!href) {
        return [literal(start, end)];
      }
      return [
        {
          kind: "image",
          start,
          end,
          href,
          alt: node.alt ?? "",
          title: node.title ?? undefined,
          children: [syntax(start, end)],
        },
      ];
    }
    if (node.type === "inlineCode") {
      const opening = /^`+/.exec(text.slice(start, end))?.[0];
      if (!opening) {
        return [literal(start, end)];
      }
      const delimiter = opening.length;
      return [
        {
          kind: "code",
          start,
          end,
          children: [
            syntax(start, start + delimiter),
            literal(start + delimiter, end - delimiter),
            syntax(end - delimiter, end),
          ],
        },
      ];
    }
    if (node.type === "strong" || node.type === "emphasis" || node.type === "link") {
      // Generated board links also work on installs without a public base URL.
      // Only this same-origin viewing route is allowed, not arbitrary local URLs.
      const href =
        node.type === "link"
          ? /^\/sessions\/[A-Za-z0-9_%!.~'()*-]+\/whiteboard\?boardId=[a-f0-9]{64}$/.test(node.url)
            ? node.url
            : webDestination(node.url)
          : undefined;
      if (node.type === "link" && (!href || !node.children.length)) {
        return [literal(start, end)];
      }
      const contentStart = node.children[0]?.position?.start.offset ?? start;
      const contentEnd = node.children.at(-1)?.position?.end.offset ?? end;
      const content = [
        syntax(start, contentStart),
        ...children(node.children, contentStart, contentEnd, autolink && node.type !== "link"),
        syntax(contentEnd, end),
      ];
      if (node.type === "link") {
        return href
          ? [{ kind: "link", start, end, href, children: content }]
          : [literal(start, end)];
      }
      return [{ kind: node.type, start, end, children: content }];
    }
    // Never autolink code examples, HTML or unresolved references.
    if ("children" in node && node.type !== "linkReference") {
      return children(node.children, start, end, autolink);
    }
    return [literal(start, end)];
  }

  return children(tree.children, 0, text.length, true, "syntax");
}
