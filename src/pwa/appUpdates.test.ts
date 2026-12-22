import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { watchForAppUpdates } from "./appUpdates";

function waitingWorker(postMessage = vi.fn()) {
  return Object.assign(new EventTarget(), { state: "installed", postMessage });
}
let serviceWorker: EventTarget & { register: ReturnType<typeof vi.fn>; controller: object | null };
let registration: EventTarget & {
  active: ReturnType<typeof waitingWorker> | null;
  waiting: ReturnType<typeof waitingWorker> | null;
  installing: (EventTarget & { state: string }) | null;
  update: ReturnType<typeof vi.fn>;
};
let windowEvents: EventTarget & { location: { reload: ReturnType<typeof vi.fn> } };
let documentEvents: EventTarget & { visibilityState: string };
let onAvailable: ReturnType<typeof vi.fn<() => void>>;
let updater: ReturnType<typeof watchForAppUpdates>;
interface NavigatorFixture {
  onLine: boolean;
  serviceWorker: typeof serviceWorker;
}
let navigatorMock: NavigatorFixture;

beforeEach(() => {
  vi.useFakeTimers();
  registration = Object.assign(new EventTarget(), {
    active: null,
    waiting: null,
    installing: null,
    update: vi.fn().mockResolvedValue(undefined),
  });
  serviceWorker = Object.assign(new EventTarget(), {
    register: vi.fn().mockResolvedValue(registration),
    controller: {},
  });
  windowEvents = Object.assign(new EventTarget(), { location: { reload: vi.fn() } });
  documentEvents = Object.assign(new EventTarget(), { visibilityState: "visible" });
  navigatorMock = { onLine: true, serviceWorker };
  vi.stubGlobal("window", windowEvents);
  vi.stubGlobal("document", documentEvents);
  vi.stubGlobal("navigator", navigatorMock);
  onAvailable = vi.fn();
});
afterEach(() => {
  updater?.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function start() {
  updater = watchForAppUpdates(onAvailable);
  await Promise.resolve();
}

it("registers only its own root worker without activating or reloading a waiting update", async () => {
  registration.waiting = waitingWorker();
  await start();
  expect(serviceWorker.register).toHaveBeenCalledWith("/sw.js", {
    scope: "/",
    updateViaCache: "none",
  });
  expect(onAvailable).toHaveBeenCalledOnce();
  expect(registration.waiting.postMessage).not.toHaveBeenCalled();
  expect(windowEvents.location.reload).not.toHaveBeenCalled();
});

it("reloads only after this window explicitly accepts and the worker activates", async () => {
  registration.waiting = waitingWorker();
  await start();
  const applied = updater.apply();
  expect(registration.waiting.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
  expect(windowEvents.location.reload).not.toHaveBeenCalled();
  serviceWorker.dispatchEvent(new Event("controllerchange"));
  await applied;
  expect(windowEvents.location.reload).toHaveBeenCalledOnce();
});

it.each([null, {}])(
  "reloads on activation without controllerchange (controller: %j)",
  async (controller) => {
    serviceWorker.controller = controller;
    const next = waitingWorker();
    registration.waiting = next;
    await start();
    const applied = updater.apply();
    registration.waiting = null;
    registration.active = next;
    next.state = "activating";
    next.dispatchEvent(new Event("statechange"));
    expect(windowEvents.location.reload).not.toHaveBeenCalled();
    next.state = "activated";
    next.dispatchEvent(new Event("statechange"));
    expect(windowEvents.location.reload).toHaveBeenCalledOnce();
    await applied;
  },
);

it("rechecks the accepted worker if both browser events are missed", async () => {
  const next = waitingWorker();
  registration.waiting = next;
  await start();
  const applied = updater.apply();
  await vi.advanceTimersByTimeAsync(5000);
  expect(next.postMessage).toHaveBeenCalledTimes(2);
  registration.waiting = null;
  registration.active = next;
  next.state = "activated";
  await vi.advanceTimersByTimeAsync(10_000);
  await applied;
  expect(windowEvents.location.reload).toHaveBeenCalledOnce();
});

it("does not activate a replacement worker during a retry", async () => {
  registration.waiting = waitingWorker();
  await start();
  const failed = expect(updater.apply()).rejects.toThrow("could not be applied");
  registration.waiting = waitingWorker();
  await vi.advanceTimersByTimeAsync(15_000);
  await failed;
  expect(registration.waiting.postMessage).not.toHaveBeenCalled();
  expect(windowEvents.location.reload).not.toHaveBeenCalled();
});

it.each([null, {}])(
  "accepts an already activated offer only on request (controller: %j)",
  async (controller) => {
    serviceWorker.controller = controller;
    const next = waitingWorker();
    registration.waiting = next;
    await start();
    registration.waiting = null;
    registration.active = next;
    next.state = "activated";
    expect(await updater.checkNow()).toBe(true);
    expect(windowEvents.location.reload).not.toHaveBeenCalled();
    await updater.apply();
    expect(windowEvents.location.reload).toHaveBeenCalledOnce();
  },
);

it("an update activated by another window prompts instead of destroying this window's draft", async () => {
  await start();
  serviceWorker.dispatchEvent(new Event("controllerchange"));
  expect(onAvailable).toHaveBeenCalledOnce();
  expect(windowEvents.location.reload).not.toHaveBeenCalled();
  await updater.apply();
  expect(windowEvents.location.reload).toHaveBeenCalledOnce();
});

it("announces a newly installed update but not the first installation", async () => {
  await start();
  const worker = Object.assign(new EventTarget(), { state: "installing" });
  registration.installing = worker;
  serviceWorker.controller = null;
  registration.dispatchEvent(new Event("updatefound"));
  worker.state = "installed";
  worker.dispatchEvent(new Event("statechange"));
  expect(onAvailable).not.toHaveBeenCalled();
  serviceWorker.controller = {};
  worker.dispatchEvent(new Event("statechange"));
  expect(onAvailable).toHaveBeenCalledOnce();
});

it("checks on foreground/reconnect and polls only while visible and online", async () => {
  await start();
  registration.update.mockClear();
  documentEvents.visibilityState = "hidden";
  await vi.advanceTimersByTimeAsync(60_000);
  expect(registration.update).not.toHaveBeenCalled();
  documentEvents.visibilityState = "visible";
  documentEvents.dispatchEvent(new Event("visibilitychange"));
  windowEvents.dispatchEvent(new Event("online"));
  expect(registration.update).toHaveBeenCalledTimes(2);
  navigatorMock.onLine = false;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(registration.update).toHaveBeenCalledTimes(2);
  await expect(updater.apply()).rejects.toThrow("Reconnect");
});

it("allows retry when activation times out and never unregisters or clears storage", async () => {
  registration.waiting = waitingWorker();
  await start();
  const result = expect(updater.apply()).rejects.toThrow("could not be applied");
  await vi.advanceTimersByTimeAsync(15_000);
  await result;
  serviceWorker.controller = null;
  registration.waiting.state = "activated";
  registration.waiting.dispatchEvent(new Event("statechange"));
  serviceWorker.dispatchEvent(new Event("controllerchange"));
  expect(windowEvents.location.reload).not.toHaveBeenCalled();
});

it("does not reload later if requesting activation throws", async () => {
  registration.waiting = waitingWorker(
    vi.fn(() => {
      throw new Error("Worker unavailable");
    }),
  );
  await start();
  await expect(updater.apply()).rejects.toThrow("Worker unavailable");
  serviceWorker.dispatchEvent(new Event("controllerchange"));
  expect(windowEvents.location.reload).not.toHaveBeenCalled();
});

it("cleans up listeners and ignores registration completing after unmount", async () => {
  let complete!: (value: typeof registration) => void;
  serviceWorker.register.mockReturnValue(
    new Promise((resolve) => {
      complete = resolve;
    }),
  );
  updater = watchForAppUpdates(onAvailable);
  updater.dispose();
  registration.waiting = waitingWorker();
  complete(registration);
  await Promise.resolve();
  serviceWorker.dispatchEvent(new Event("controllerchange"));
  windowEvents.dispatchEvent(new Event("online"));
  await vi.advanceTimersByTimeAsync(60_000);
  expect(onAvailable).not.toHaveBeenCalled();
  expect(registration.update).not.toHaveBeenCalled();
});

it("manual checks rediscover a waiting worker even after a banner is dismissed", async () => {
  await start();
  onAvailable.mockClear();
  registration.waiting = waitingWorker();
  expect(await updater.checkNow()).toBe(true);
  expect(onAvailable).toHaveBeenCalledOnce();
  expect(registration.waiting.postMessage).not.toHaveBeenCalled();
});

it("manual checks surface worker registration and update failures", async () => {
  serviceWorker.register.mockRejectedValue(new Error("Storage blocked"));
  await start();
  await expect(updater.checkNow()).rejects.toThrow("Storage blocked");
  updater.dispose();
  serviceWorker.register.mockResolvedValue(registration);
  await start();
  registration.update.mockRejectedValue(new Error("Server unavailable"));
  await expect(updater.checkNow()).rejects.toThrow("Server unavailable");
});

it("waits for a downloading worker before declaring the update ready", async () => {
  await start();
  const worker = Object.assign(new EventTarget(), { state: "installing" });
  registration.installing = worker;
  let completed = false;
  const checked = updater.checkNow().then((value) => {
    completed = true;
    return value;
  });
  await Promise.resolve();
  await Promise.resolve();
  expect(completed).toBe(false);
  registration.waiting = waitingWorker();
  worker.state = "installed";
  worker.dispatchEvent(new Event("statechange"));
  expect(await checked).toBe(true);
  expect(windowEvents.location.reload).not.toHaveBeenCalled();
});

it("reports download failure and timeouts instead of returning up to date", async () => {
  await start();
  const worker = Object.assign(new EventTarget(), { state: "installing" });
  registration.installing = worker;
  const failed = expect(updater.checkNow()).rejects.toThrow("could not be downloaded");
  await Promise.resolve();
  await Promise.resolve();
  worker.state = "redundant";
  worker.dispatchEvent(new Event("statechange"));
  await failed;
  worker.state = "installing";
  const timedOut = expect(updater.checkNow()).rejects.toThrow("timed out");
  await vi.advanceTimersByTimeAsync(15_000);
  await timedOut;
});
