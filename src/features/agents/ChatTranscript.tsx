import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import type { ChatMessage } from "../../../packages/pi-live-chat/protocol";
import { BranchIcon, ImageIcon, LightbulbIcon } from "../../shared/ui/Icons";
import { StateIcon, StateNotice } from "../../shared/ui/StateFeedback";
import { ChatMessageText } from "./ChatMessageText";
import { ChatMessageCopyButton } from "./ChatMessageCopyButton";
import { videoIdPattern } from "../../../packages/pi-live-chat/protocol";
import { ImageLightbox, VideoThumbnail } from "./ImageLightbox";
import { annotationHighlights } from "./annotations";
import type { Annotation, AnnotationEditHandler } from "./annotations";
import styles from "./Console.module.css";
import a11yStyles from "../../styles/accessibility.module.css";

export interface ChatTranscriptProps {
  messages: Array<ChatMessage>;
  truncated: boolean;
  showThinking: boolean;
  cwd?: string;
  id?: string;
  testId?: string;
  before?: ReactNode;
  after?: ReactNode;
  transcriptRef?: RefObject<HTMLElement | null>;
  annotations?: Array<Annotation>;
  onAnnotationEdit?: AnnotationEditHandler;
  interacting?: boolean;
  /** Increment for an explicit local send, never for streaming or snapshot updates. */
  followRequest?: number;
  onImageOpenChange?: (open: boolean) => void;
  onBranch?: (message: ChatMessage) => void;
  branchDisabled?: boolean;
}
function isVideoUrl(url: string) {
  return url.startsWith("/api/uploads/") && videoIdPattern.test(url.slice("/api/uploads/".length));
}
function ChatAttachment({ url, onOpen }: { url: string; onOpen: () => void }) {
  const [unavailable, setUnavailable] = useState(false);
  if (unavailable) {
    return (
      <div
        className={styles["chat-attachment-unavailable"]}
        role="img"
        aria-label="Attachment unavailable"
      >
        <ImageIcon />
        <span>Attachment no longer available</span>
      </div>
    );
  }
  if (isVideoUrl(url)) {
    return (
      <button type="button" aria-label="Open attached video" onClick={onOpen}>
        <VideoThumbnail url={url} />
      </button>
    );
  }
  return (
    <button type="button" aria-label="Open attached image" onClick={onOpen}>
      <img src={url} alt="User attachment" loading="lazy" onError={() => setUnavailable(true)} />
    </button>
  );
}

// Compare local calendar dates, not elapsed hours across daylight saving changes.
function calendarDay(date: Date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000;
}

function useToday() {
  const [today, setToday] = useState(() => new Date());
  useEffect(() => {
    const midnight = new Date(today);
    midnight.setHours(24, 0, 0, 0);
    const timer = setTimeout(() => setToday(new Date()), midnight.getTime() - Date.now());
    return () => clearTimeout(timer);
  }, [today]);
  return today;
}

const weekday = new Intl.DateTimeFormat("en-GB", { weekday: "short" });
const shortDate = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" });
const longDate = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

function messageDates(messages: Array<ChatMessage>, today: Date) {
  const dates = new Map<string, { date: Date; label: string; showDivider: boolean }>();
  const currentDay = calendarDay(today);
  let previousDay: number | undefined;
  for (const message of messages) {
    if (
      (message.role !== "user" && message.role !== "assistant") ||
      message.timestamp === undefined
    ) {
      continue;
    }
    const date = new Date(message.timestamp);
    if (!Number.isFinite(date.getTime())) {
      continue;
    }
    const day = calendarDay(date);
    dates.set(message.id, {
      date,
      label: dayLabel(date, today, currentDay - day),
      showDivider: previousDay !== undefined && day !== previousDay,
    });
    previousDay = day;
  }
  return dates;
}

function dayLabel(date: Date, today: Date, age: number) {
  if (age === 0) {
    return "Today";
  }
  if (age === 1) {
    return "Yesterday";
  }
  if (age > 1 && age < 7) {
    return weekday.format(date);
  }
  return date.getFullYear() === today.getFullYear()
    ? shortDate.format(date)
    : longDate.format(date);
}

function ChatTimestamp({ date, label }: { date: Date; label: string }) {
  const time = date.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const fullDate = date.toLocaleString(undefined, {
    dateStyle: "full",
    timeStyle: "long",
    hourCycle: "h23",
  });
  return (
    <time
      className={styles["chat-message__timestamp"]}
      dateTime={date.toISOString()}
      title={fullDate}
      aria-label={fullDate}
    >
      {label === "Today" ? time : `${label}, ${time}`}
    </time>
  );
}

/** The same transcript in chat and whiteboard; its container controls only the layout. */
export function ChatTranscript({
  messages,
  truncated,
  showThinking,
  cwd,
  id,
  testId = "chat-transcript",
  before,
  after,
  transcriptRef,
  annotations = [],
  onAnnotationEdit,
  interacting = false,
  followRequest = 0,
  onImageOpenChange,
  onBranch,
  branchDisabled = false,
}: ChatTranscriptProps) {
  const today = useToday();
  const dates = messageDates(messages, today);
  const output = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const readerTop = useRef(0);
  const appliedTop = useRef(0);
  const lastFollowRequest = useRef(followRequest);
  const touchY = useRef<number | null>(null);
  const [image, setImage] = useState<{ urls: Array<string>; index: number } | null>(null);
  const imageOpen = Boolean(image);
  const recordReaderScroll = useCallback((element: HTMLDivElement) => {
    const maxTop = Math.max(0, element.scrollHeight - element.clientHeight);
    // Geometry can clamp our last write before the resize callback runs.
    // That automatic movement is not the reader scrolling upward.
    const previousTop = appliedTop.current;
    if (element.scrollTop === previousTop || element.scrollTop === Math.min(previousTop, maxTop)) {
      return;
    }
    appliedTop.current = element.scrollTop;
    readerTop.current = element.scrollTop;
    // Any upward movement pauses following, even within bottom rounding tolerance.
    // Resume only when the reader scrolls back down to the bottom.
    following.current =
      element.scrollTop > previousTop &&
      element.scrollHeight - element.scrollTop - element.clientHeight <= 1;
  }, []);
  const alignScroll = useCallback(() => {
    const element = output.current;
    if (!element || interacting) {
      return;
    }
    // Native scrolling can move the viewport before its scroll event arrives.
    // Don't overwrite that movement with the previous frame's reading position.
    if (!following.current) {
      recordReaderScroll(element);
    }
    const target = following.current ? element.scrollHeight : readerTop.current;
    if (element.scrollTop !== target || target > element.scrollHeight - element.clientHeight) {
      element.scrollTop = target;
    }
    // Ignore our own scroll event, including browser clamping after a resize.
    appliedTop.current = element.scrollTop;
  }, [interacting, recordReaderScroll]);
  // Parent-driven expansion changes geometry even when messages are unchanged.
  useLayoutEffect(() => {
    if (followRequest !== lastFollowRequest.current) {
      lastFollowRequest.current = followRequest;
      following.current = true;
    }
    alignScroll();
  });
  useEffect(() => {
    if (!output.current || typeof ResizeObserver === "undefined") {
      return;
    }
    let frame = 0;
    const observer = new ResizeObserver(() => {
      // Do not write scroll/layout during observer delivery (notably on WebKit).
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(alignScroll);
    });
    observer.observe(output.current);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [alignScroll]);
  useEffect(() => {
    onImageOpenChange?.(imageOpen);
    return () => onImageOpenChange?.(false);
  }, [imageOpen, onImageOpenChange]);
  function pauseFollowing() {
    const element = output.current;
    if (!element || !following.current) {
      return;
    }
    following.current = false;
    readerTop.current = element.scrollTop;
    appliedTop.current = element.scrollTop;
  }
  return (
    <>
      <div
        ref={(node) => {
          output.current = node;
          if (transcriptRef) {
            transcriptRef.current = node;
          }
        }}
        id={id}
        className={styles["chat-transcript"]}
        data-ui="chat-transcript"
        data-testid={testId}
        data-empty={!messages.length || undefined}
        aria-label="Conversation history"
        tabIndex={0}
        onLoadCapture={alignScroll}
        onWheel={(event) => {
          if (event.deltaY < 0) {
            pauseFollowing();
          }
        }}
        onTouchStart={(event) => {
          touchY.current = event.touches[0]?.clientY ?? null;
        }}
        onTouchMove={(event) => {
          const nextY = event.touches[0]?.clientY ?? null;
          if (nextY !== null && touchY.current !== null && nextY > touchY.current) {
            pauseFollowing();
          }
          touchY.current = nextY;
        }}
        onPointerDown={(event) => {
          if (event.pointerType !== "mouse" || event.button !== 0) {
            return;
          }
          const element = event.currentTarget;
          const left = element.getBoundingClientRect().left;
          // Native scrollbar interaction, including a left-side RTL scrollbar.
          if (
            event.clientX >= left + element.clientLeft + element.clientWidth ||
            event.clientX < left + element.clientLeft
          ) {
            pauseFollowing();
          }
        }}
        onKeyDown={(event) => {
          if (
            ["ArrowUp", "PageUp", "Home"].includes(event.key) ||
            (event.key === " " && event.shiftKey && event.target === event.currentTarget)
          ) {
            pauseFollowing();
          }
        }}
        onScroll={() => {
          const element = output.current;
          if (!element) {
            return;
          }
          // Browser layout/keyboard clamping can move scrollTop several times
          // before this event. Only reader input should leave follow mode.
          if (following.current) {
            alignScroll();
            return;
          }
          recordReaderScroll(element);
        }}
      >
        {before}
        {truncated ? (
          <StateNotice kind="info">
            Showing a bounded recent transcript; some content is omitted.
          </StateNotice>
        ) : null}
        {messages
          .filter((message) => showThinking || message.role !== "thinking")
          .map((message) => {
            const stamp = dates.get(message.id);
            return message.role === "status" ? (
              <StateNotice kind="info" key={message.id}>
                {message.text}
              </StateNotice>
            ) : message.role === "thinking" ? (
              <div
                className={styles["chat-thinking"]}
                key={message.id}
                data-message-id={message.id}
              >
                <LightbulbIcon />
                <span className={a11yStyles["sr-only"]}>Thinking: </span>
                <ChatMessageText text={message.text} cwd={cwd} />
              </div>
            ) : message.role === "tool" ? (
              <details
                className={
                  styles["chat-tool"] + " " + (message.isError ? styles["chat-tool--error"] : "")
                }
                data-testid="chat-tool"
                onToggle={alignScroll}
                data-message-id={message.id}
                key={message.id}
              >
                <summary>{message.toolName ?? "Tool result"}</summary>
                <pre>{message.text}</pre>
              </details>
            ) : (
              <Fragment key={message.id}>
                {stamp?.showDivider ? (
                  <div className={styles["chat-day"]} role="separator" aria-label={stamp.label}>
                    {stamp.label}
                  </div>
                ) : null}
                <article
                  className={
                    styles["chat-message"] +
                    " " +
                    (message.role === "user" ? styles["chat-message--user"] : "")
                  }
                  data-message-id={message.id}
                  data-role={message.role}
                >
                  <header className={styles["chat-message__meta"]}>
                    <span data-ui="chat-message-sender">
                      {message.role === "user" ? "You" : "Agent"}
                    </span>
                    {stamp ? <ChatTimestamp date={stamp.date} label={stamp.label} /> : null}
                    {message.text ? <ChatMessageCopyButton text={message.text} /> : null}
                    {onBranch && !message.id.startsWith("live:") ? (
                      <button
                        type="button"
                        className={styles["chat-message__copy"]}
                        data-message-control
                        aria-label="Jump back here"
                        title="Jump back here"
                        disabled={branchDisabled}
                        onClick={() => onBranch(message)}
                      >
                        <BranchIcon />
                      </button>
                    ) : null}
                  </header>
                  {message.text ? (
                    <div className={styles["chat-message__bubble"]} data-ui="chat-message-bubble">
                      <ChatMessageText
                        text={message.text}
                        cwd={cwd}
                        annotationSource={message.role === "assistant" ? message.id : undefined}
                        annotationFeedback={message.role === "user"}
                        highlights={annotationHighlights(message, annotations)}
                        onAnnotationEdit={onAnnotationEdit}
                      />
                    </div>
                  ) : null}
                  {message.attachments?.length ? (
                    <div className={styles["chat-message__attachments"]}>
                      {message.attachments.map((url, index) => (
                        <ChatAttachment
                          key={url + index}
                          url={url}
                          onOpen={() => {
                            if (message.attachments) {
                              setImage({ urls: message.attachments, index });
                            }
                          }}
                        />
                      ))}
                    </div>
                  ) : null}
                </article>
              </Fragment>
            );
          })}
        {!messages.length ? (
          <div className={styles["terminal-state"]}>
            <StateIcon kind="empty" />
            <p>No messages yet.</p>
          </div>
        ) : null}
        {after}
      </div>
      {image ? (
        <ImageLightbox
          images={image.urls.map((url) => ({
            url,
            video: isVideoUrl(url),
            alt: "Expanded user attachment",
          }))}
          index={image.index}
          onIndexChange={(index) => setImage((current) => current && { ...current, index })}
          onClose={() => setImage(null)}
        />
      ) : null}
    </>
  );
}
