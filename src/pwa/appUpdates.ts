/** Update lifecycle is per page: accepting an update in another tab never reloads this one. */
export function watchForAppUpdates(onAvailable: () => void) {
  const serviceWorker = navigator.serviceWorker;
  let registration: ServiceWorkerRegistration | undefined;
  let disposed = false;
  let controllerChanged = false;
  let offered: ServiceWorker | null = null;
  let pending: { activate: () => void; cancel: () => void } | undefined;
  // A page can miss controllerchange. Only accept the exact update we offered.
  const applicableWorker = () => {
    if (registration?.waiting) {
      offered = registration.waiting;
      return offered;
    }
    return offered === registration?.active ? offered : null;
  };
  const cleanups: Array<() => void> = [];

  const controllerChange = () => {
    controllerChanged = true;
    if (pending) {
      pending.activate();
    } else {
      onAvailable();
    }
  };
  serviceWorker.addEventListener("controllerchange", controllerChange);

  const check = () => {
    if (navigator.onLine && document.visibilityState === "visible") {
      void registration?.update().catch(() => {
        // Being online does not guarantee the tailnet/backend is reachable.
      });
    }
  };
  document.addEventListener("visibilitychange", check);
  window.addEventListener("online", check);
  const interval = setInterval(check, 60_000);

  let registrationError: unknown;
  const ready = serviceWorker
    .register("/sw.js", { scope: "/", updateViaCache: "none" })
    .then((value) => {
      if (disposed) {
        return;
      }
      registration = value;
      const watchInstalling = () => {
        const worker = value.installing;
        if (!worker) {
          return;
        }
        const replacing = !!value.active;
        const stateChange = () => {
          if (worker.state === "installed" && (replacing || serviceWorker.controller)) {
            offered = worker;
            onAvailable();
          }
        };
        worker.addEventListener("statechange", stateChange);
        cleanups.push(() => worker.removeEventListener("statechange", stateChange));
      };
      value.addEventListener("updatefound", watchInstalling);
      cleanups.push(() => value.removeEventListener("updatefound", watchInstalling));
      if (applicableWorker()) {
        onAvailable();
      }
      watchInstalling();
      check();
    })
    .catch((error: unknown) => {
      // Keep the app usable, but surface failures to a manual update check.
      registrationError = error;
    });

  return {
    async checkNow() {
      await ready;
      if (disposed) {
        throw new Error("Update checking was stopped. Try again.");
      }
      if (!registration) {
        throw new Error(
          registrationError instanceof Error
            ? registrationError.message
            : "App update storage is unavailable.",
        );
      }
      await registration.update();
      const worker = registration.installing;
      if (worker && worker.state !== "installed" && worker.state !== "activated") {
        await new Promise<void>((resolve, reject) => {
          const finish = () => {
            clearTimeout(timer);
            worker.removeEventListener("statechange", changed);
          };
          const changed = () => {
            if (worker.state === "installed" || worker.state === "activated") {
              finish();
              resolve();
            } else if (worker.state === "redundant") {
              finish();
              reject(new Error("The update could not be downloaded. Try again."));
            }
          };
          const timer = setTimeout(() => {
            finish();
            reject(new Error("The update download timed out. Try again."));
          }, 15_000);
          worker.addEventListener("statechange", changed);
          changed();
        });
      }
      const available = Boolean(applicableWorker() || controllerChanged);
      if (available) {
        onAvailable();
      }
      return available;
    },
    async apply() {
      if (!navigator.onLine) {
        throw new Error("Reconnect before refreshing.");
      }
      if (controllerChanged) {
        window.location.reload();
        return;
      }
      const worker = applicableWorker();
      if (!worker) {
        throw new Error("The update is not ready. Try again shortly.");
      }
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(retry);
          clearTimeout(timer);
          worker.removeEventListener("statechange", changed);
          pending = undefined;
        };
        const activate = () => {
          cleanup();
          resolve();
          window.location.reload();
        };
        const fail = (error: unknown) => {
          cleanup();
          reject(error);
        };
        const changed = () => {
          if (registration?.active === worker && worker.state === "activated") {
            activate();
          } else if (worker.state === "redundant") {
            fail(new Error("The update was replaced. Check for updates again."));
          }
        };
        const requestActivation = () => {
          try {
            if (registration?.waiting === worker && worker.state === "installed") {
              worker.postMessage({ type: "SKIP_WAITING" });
            }
            changed();
          } catch (error) {
            fail(error);
          }
        };
        const retry = setTimeout(requestActivation, 5000);
        const timer = setTimeout(() => {
          // Recheck the registration in case neither lifecycle event reached this page.
          changed();
          if (pending) {
            fail(
              new Error(
                "The update could not be applied. Save drafts, then close and reopen all Fernblick tabs and windows.",
              ),
            );
          }
        }, 15_000);
        pending = {
          activate,
          cancel: () => {
            cleanup();
            resolve();
          },
        };
        worker.addEventListener("statechange", changed);
        requestActivation();
      });
    },
    dispose() {
      disposed = true;
      pending?.cancel();
      clearInterval(interval);
      cleanups.forEach((cleanup) => cleanup());
      serviceWorker.removeEventListener("controllerchange", controllerChange);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("online", check);
    },
  };
}
