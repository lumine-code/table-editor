"use strict";

const activeClients = new Set();
const IDLE_TIMEOUT_MS = 15_000;

class RowSortWorker {
  sort(readKeys, direction) {
    this.cancel();
    clearTimeout(this.idleTimer);
    return new Promise((resolve, reject) => {
      const request = { resolve, reject };
      this.request = request;
      activeClients.add(this);
      // Capture after synchronous edits have settled. A superseded request
      // can often be dropped before reading any keys or starting a worker.
      queueMicrotask(() => {
        if (this.request !== request) return;
        try {
          const keys = readKeys();
          if (this.request !== request) return;
          request.length = keys.length;
          this.worker ??= this.startWorker();
          this.worker.ref?.();
          this.worker.postMessage({ keys, direction });
        } catch (error) {
          this.fail(error);
        }
      });
    });
  }

  startWorker() {
    const entry = require.resolve("./row-sort-worker");
    let worker;
    const onMessage = (indices) => {
      if (this.worker !== worker || !this.request) return;
      if (
        !(indices instanceof Uint32Array) ||
        indices.length !== this.request.length
      ) {
        this.fail(new Error("Invalid table sort worker result"));
        return;
      }
      const { resolve } = this.request;
      this.request = null;
      worker.unref?.();
      this.idleTimer = setTimeout(() => this.dispose(), IDLE_TIMEOUT_MS);
      this.idleTimer.unref?.();
      resolve(indices);
    };
    const onError = (error) => {
      if (this.worker === worker) this.fail(error);
    };
    const onMessageError = () =>
      onError(new Error("Unable to read the table sort worker result"));

    if (process.type === "renderer") {
      // Lumine enables Node integration in Chromium workers, including ASAR loading.
      const source = `require(${JSON.stringify(entry)}).connect(self);`;
      this.url = URL.createObjectURL(
        new Blob([source], { type: "text/javascript" }),
      );
      // eslint-disable-next-line n/no-unsupported-features/node-builtins -- Chromium Worker in Electron.
      worker = new globalThis.Worker(this.url);
      worker.onmessage = ({ data }) => onMessage(data);
      worker.onerror = (event) => {
        event.preventDefault();
        onError(new Error(event.message || "Table sort worker failed"));
      };
      worker.addEventListener("messageerror", onMessageError, { once: true });
    } else {
      const { Worker } = require("node:worker_threads");
      worker = new Worker(entry);
      worker.on("message", onMessage);
      worker.on("error", onError);
      worker.on("messageerror", onMessageError);
      worker.on("exit", (code) =>
        onError(new Error(`Table sort worker exited with code ${code}`)),
      );
    }
    return worker;
  }

  fail(error) {
    const request = this.request;
    this.request = null;
    this.dispose();
    request?.reject(error);
  }

  cancel() {
    if (this.request) this.dispose();
  }

  dispose() {
    this.request?.resolve(null);
    this.request = null;
    clearTimeout(this.idleTimer);
    const worker = this.worker;
    this.worker = null;
    activeClients.delete(this);
    try {
      worker?.terminate()?.catch(() => {});
    } finally {
      if (this.url) URL.revokeObjectURL(this.url);
      this.url = null;
    }
  }
}

function cancelRowSorts() {
  for (const client of activeClients) client.dispose();
}

module.exports = { cancelRowSorts, RowSortWorker };
