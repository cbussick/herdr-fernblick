import { chmod, link, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { saveImageUpload, readImageUpload } from "./imageUploads.js";
import { prepareVideos } from "../../packages/pi-live-chat/videos.js";
import { splitVideos } from "../../packages/pi-live-chat/videoPrompt.js";
import { projectMessage } from "../../packages/pi-live-chat/projector.js";
import { prepareImages } from "../../packages/pi-live-chat/images.js";
import { createHttpServer } from "../http/server.js";
import { HerdrService } from "../herdr/herdrService.js";
import { LiveBridge } from "../pi/liveBridge.js";
import { agentSchema, attachmentUploadSchema } from "../../src/shared/api/contracts.js";
import { ackSchema } from "../../packages/pi-live-chat/protocol.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fb-img-"));
  vi.stubEnv("FERNBLICK_UPLOAD_DIR", dir);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});
const examples = [
  ["image/png", Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])],
  ["image/jpeg", Buffer.from([255, 216, 0, 255, 217])],
  ["image/gif", Buffer.from("GIF89a")],
  ["image/webp", Buffer.from("RIFF0000WEBP")],
] as const;
it.each(examples)(
  "uploads and safely prepares %s as typed ImageContent",
  async (mimeType, bytes) => {
    const saved = await saveImageUpload(bytes, mimeType);
    expect(await readImageUpload(saved.id)).toEqual(bytes);
    expect(await prepareImages([saved.id])).toEqual([
      { type: "image", data: bytes.toString("base64"), mimeType },
    ]);
  },
);
it("rejects traversal, mismatched magic, oversized files, symlinks, hard links and public files/directories", async () => {
  await expect(readImageUpload("../../secret.png")).rejects.toThrow();
  await expect(saveImageUpload(Buffer.from("not png"), "image/png")).rejects.toThrow();
  const id = `${randomUUID()}.png`;
  const bytes = Buffer.alloc(10 * 1024 * 1024 + 1);
  examples[0][1].copy(bytes);
  await writeFile(join(dir, id), bytes, { mode: 0o600 });
  await expect(readImageUpload(id)).rejects.toThrow("oversized");
  const saved = await saveImageUpload(examples[0][1], "image/png");
  const linked = `${randomUUID()}.png`;
  await symlink(saved.path, join(dir, linked));
  await expect(readImageUpload(linked)).rejects.toThrow();
  const hard = `${randomUUID()}.png`;
  await link(saved.path, join(dir, hard));
  await expect(readImageUpload(hard)).rejects.toThrow("Unsafe");
  await rm(join(dir, hard));
  await chmod(saved.path, 0o644);
  await expect(readImageUpload(saved.id)).rejects.toThrow("Unsafe");
  await chmod(saved.path, 0o600);
  await chmod(dir, 0o755);
  await expect(readImageUpload(saved.id)).rejects.toThrow("0700");
});
it("keeps the HTTP 10 MiB upload limit and accepts image-only commands with ten IDs, not base64", async () => {
  const service = new HerdrService({
    request: async () => {
      throw new Error("Unexpected Herdr request");
    },
  });
  vi.spyOn(service, "getAgent").mockResolvedValue(
    agentSchema.parse({
      pane_id: "p1",
      agent_status: "idle",
      focused: false,
      revision: 0,
      tab_id: "t1",
      workspace_id: "w1",
    }),
  );
  const bridge = new LiveBridge(join(dir, "pi.sock"), join(dir, "herdr.sock"));
  const request = vi
    .spyOn(bridge, "request")
    .mockResolvedValue(ackSchema.parse({ type: "ack", id: randomUUID(), outcome: "invoked" }));
  const server = createHttpServer(service, dir, bridge);
  await new Promise<void>((done) => {
    server.listen(0, "127.0.0.1", done);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected listening TCP server");
  }
  const base = `http://127.0.0.1:${address.port}`;
  try {
    const bytes = Buffer.alloc(10 * 1024 * 1024);
    examples[0][1].copy(bytes);
    const response = await fetch(base + "/api/uploads/images", {
      method: "POST",
      headers: { Origin: base, "Content-Type": "image/png" },
      body: bytes,
    });
    expect(response.status).toBe(201);
    const saved = attachmentUploadSchema.parse(await response.json());
    expect((await (await fetch(base + saved.url)).arrayBuffer()).byteLength).toBe(bytes.length);
    const target = { runtime: randomUUID(), epoch: randomUUID(), sessionId: "session" };
    const send = (attachments: Array<string>) =>
      fetch(base + "/api/agents/p1/prompt", {
        method: "POST",
        headers: { Origin: base, "Content-Type": "application/json" },
        body: JSON.stringify({ target, text: "", attachments }),
      });
    expect((await send(Array(10).fill(saved.id))).status).toBe(200);
    expect(request).toHaveBeenCalledWith(expect.anything(), target, {
      action: "send",
      text: "",
      attachments: Array(10).fill(saved.id),
    });
    const uploadVideo = (body: Buffer) =>
      fetch(base + "/api/uploads/videos", {
        method: "POST",
        headers: { Origin: base, "Content-Type": "video/mp4" },
        body: new Uint8Array(body),
      });
    expect((await uploadVideo(examples[0][1])).status).toBe(400);
    const videoResponse = await uploadVideo(
      Buffer.from("000000146674797069736f6d0000000069736f6d", "hex"),
    );
    expect(videoResponse.status).toBe(201);
    const clip = attachmentUploadSchema.parse(await videoResponse.json());
    const partial = await fetch(base + clip.url, { headers: { Range: "bytes=4-7" } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("Content-Type")).toBe("video/mp4");
    expect(partial.headers.get("Content-Range")).toBe("bytes 4-7/20");
    expect(await partial.text()).toBe("ftyp");
    expect((await fetch(base + clip.url, { headers: { Range: "bytes=20-" } })).status).toBe(416);
    expect((await send([clip.id])).status).toBe(200);
    expect((await send([clip.id, saved.id])).status).toBe(200);
    const prompt = await prepareVideos("Review", [clip.id]);
    expect(prompt).toContain(clip.path);
    expect(splitVideos(prompt)).toEqual({ text: "Review", ids: [clip.id] });
    expect(projectMessage({ role: "user", content: prompt }, "u")[0]).toMatchObject({
      text: "Review",
      attachments: [clip.url],
    });
    await expect(prepareImages([clip.id])).rejects.toThrow();
    await chmod(clip.path, 0o644);
    await expect(prepareVideos("", [clip.id])).rejects.toThrow("Unsafe");
    expect((await send([])).status).toBe(400);
    expect((await send(Array(11).fill(saved.id))).status).toBe(400);
    const oversized = await fetch(base + "/api/uploads/images", {
      method: "POST",
      headers: { Origin: base, "Content-Type": "image/png" },
      body: Buffer.concat([bytes, Buffer.from([0])]),
    });
    expect(oversized.status).toBe(413);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => {
      server.close(() => done());
    });
  }
});
