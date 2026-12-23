import { MAX_ATTACHMENTS, videoIdPattern } from "./protocol.js";

// Only the trailing file references appended by prepareVideos become attachments.
export function splitVideos(body: string) {
  const ids: Array<string> = [];
  let end = body.length;
  while (ids.length < MAX_ATTACHMENTS && body[end - 1] === "]") {
    const start = body.lastIndexOf("\n", end - 1) + 1;
    const line = body.slice(start, end);
    const id = line.slice(line.lastIndexOf("/") + 1, -1);
    if (!line.startsWith("[Attached video: /") || !videoIdPattern.test(id)) {
      break;
    }
    ids.unshift(id);
    end = Math.max(0, start - 1);
  }
  return { text: body.slice(0, end), ids };
}
export function attachmentPreviewText(body: string) {
  const { text, ids } = splitVideos(body);
  return ids.length ? text || "Video attachment" : body;
}
