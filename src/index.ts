import type { AsyncLocalStorage } from "node:async_hooks";

export interface UseContext<T> {
  /**
   * Get the current context. Throws if no context is set.
   */
  use: () => T;
  /**
   * Get the current context. Returns `null` when no context is set.
   */
  tryUse: () => T | null;
  /**
   * Set the context as Singleton Pattern.
   */
  set: (instance?: T, replace?: boolean) => void;
  /**
   * Clear current context.
   */
  unset: () => void;
  /**
   * Exclude a synchronous function with the provided context.
   */
  call: <R>(instance: T, callback: () => R) => R;
  /**
   * Exclude an asynchronous function with the provided context.
   * Requires installing the transform plugin to work properly.
   */
  callAsync: <R>(instance: T, callback: () => R | Promise<R>) => Promise<R>;
}

/**
 * A single scope frame on the per-context frame stack.
 *
 * Every `call` / `callAsync` entry pushes a frame; leaving the scope pops it
 * back to the previous frame. Async checkpoints recover the frame that owns
 * the suspended continuation by its `instance`.
 */
export interface ContextFrame<T = any> {
  instance: T;
}

type OnAsyncRestore = () => void;
type OnAsyncLeave = () => void | OnAsyncRestore;

export interface ContextOptions {
  /**
   * Enable native async context support using `AsyncLocalStorage`.
   */
  asyncContext?: boolean;
  /**
   * Custom `AsyncLocalStorage` implementation.
   *
   * Defaults to `globalThis.AsyncLocalStorage` or the one from `node:async_hooks` if available.
   */
  AsyncLocalStorage?: typeof AsyncLocalStorage;
}

function _getAsyncLocalStorage(): typeof AsyncLocalStorage | undefined {
  return (
    (globalThis as any).AsyncLocalStorage ||
    globalThis.process?.getBuiltinModule?.("node:async_hooks")
      ?.AsyncLocalStorage
  );
}

// Some runtimes (e.g. Cloudflare workerd) don't expose `WeakRef`. Fall back to a
// strong reference: the instance is no longer GC'd early, but behavior is correct.
// https://github.com/unjs/unctx/issues/149
const _WeakRef: typeof WeakRef =
  globalThis.WeakRef ||
  (class StrongRef<T extends object> {
    #value: T;
    constructor(value: T) {
      this.#value = value;
    }
    deref() {
      return this.#value;
    }
  } as unknown as typeof WeakRef);

export function createContext<T = any>(
  opts: ContextOptions = {},
): UseContext<T> {
  let currentInstance: T | undefined;

  // Stack of entered scope frames. It replaces the single current-instance
  // slot of the fallback (non-`AsyncLocalStorage`) path: a nested inner scope
  // pushes its own frame and popping it restores the outer frame instead of
  // clearing the shared slot and stranding the outer scope.
  const frames: ContextFrame<T>[] = [];

  const checkConflict = (instance: T | undefined) => {
    const topFrame = frames[frames.length - 1];
    const activeInstance = topFrame ? topFrame.instance : currentInstance;
    if (activeInstance && activeInstance !== instance) {
      throw new Error("Context conflict");
    }
  };

  const pushFrame = (instance: T): ContextFrame<T> => {
    const frame: ContextFrame<T> = { instance };
    frames.push(frame);
    return frame;
  };

  const removeFrame = (frame: ContextFrame<T>): void => {
    const index = frames.lastIndexOf(frame);
    if (index !== -1) {
      frames.splice(index, 1);
    }
  };

  // Restore a frame after an `await` checkpoint. Nested/concurrent scopes may
  // have moved the stack while the continuation was suspended, so the frame
  // is located by its instance and brought back to the top. The canonical
  // frame object is re-attached when it was detached at the synchronous yield.
  const restoreFrame = (frame: ContextFrame<T>): void => {
    const index = frames.indexOf(frame);
    if (index === -1) {
      for (let i = frames.length - 1; i >= 0; i--) {
        if (frames[i]?.instance === frame.instance) {
          frames.splice(i, 1);
        }
      }
      frames.push(frame);
      return;
    }
    if (index !== frames.length - 1) {
      frames.splice(index, 1);
      frames.push(frame);
    }
  };

  // Async context support
  let als: AsyncLocalStorage<any>;
  if (opts.asyncContext) {
    const _AsyncLocalStorage: typeof AsyncLocalStorage<any> | undefined =
      opts.AsyncLocalStorage || _getAsyncLocalStorage();
    if (_AsyncLocalStorage) {
      als = new _AsyncLocalStorage();
    } else {
      console.warn("[unctx] `AsyncLocalStorage` is not provided.");
    }
  }

  // Wrap object instances in a WeakRef before storing them in AsyncLocalStorage.
  // A long-lived async resource (e.g. a timer) created inside `als.run()` pins the
  // ALS store for its whole lifetime; storing the instance directly would keep the
  // entire instance alive and leak memory. A WeakRef lets the instance be GC'd while
  // the (tiny) wrapper is retained. Primitives can't be WeakRef targets, so they are
  // stored as-is. https://github.com/unjs/unctx/issues/100
  const _wrapInstance = (instance: T) =>
    als && instance !== null && typeof instance === "object"
      ? { __unctx_weak: new _WeakRef(instance as object) }
      : instance;
  const _unwrapInstance = (store: any) =>
    store && store.__unctx_weak ? store.__unctx_weak.deref() : store;

  const _getCurrentInstance = () => {
    // TODO: Investigate better solution to make sure currentInstance is in sync with AsyncLocalStorage
    // https://github.com/unjs/unctx/issues/100
    if (als /* && currentInstance === undefined */) {
      const store = als.getStore();
      if (store !== undefined) {
        return _unwrapInstance(store);
      }
    }
    const topFrame = frames[frames.length - 1];
    return topFrame ? topFrame.instance : currentInstance;
  };

  return {
    use: () => {
      const _instance = _getCurrentInstance();
      if (_instance === undefined) {
        throw new Error("Context is not available");
      }
      return _instance;
    },
    tryUse: () => {
      return _getCurrentInstance() ?? null;
    },
    // The singleton slot is managed exclusively by `set`/`unset` and is kept
    // separate from the scoped frame stack so the singleton semantics are
    // unchanged.
    set: (instance: T | undefined, replace?: boolean) => {
      if (!replace) {
        checkConflict(instance);
      }
      currentInstance = instance;
    },
    unset: () => {
      currentInstance = undefined;
    },
    call: (instance: T, callback) => {
      checkConflict(instance);
      const frame = pushFrame(instance);
      try {
        return als ? als.run(_wrapInstance(instance), callback) : callback();
      } finally {
        removeFrame(frame);
      }
    },
    async callAsync(instance: T, callback) {
      const frame = pushFrame(instance);
      const onRestore: OnAsyncRestore = () => {
        restoreFrame(frame);
      };
      const onLeave: OnAsyncLeave = () =>
        frames[frames.length - 1]?.instance === instance
          ? onRestore
          : undefined;
      asyncHandlers.add(onLeave);
      try {
        const r = als ? als.run(_wrapInstance(instance), callback) : callback();
        // The synchronous prefix has finished. Pop this frame so the previous
        // (outer) frame becomes current again. With the transform installed,
        // every `await` checkpoint re-activates this frame through `onRestore`;
        // without the transform the context stays unavailable after the first
        // `await`, so callers must still null-check via `tryUse`.
        removeFrame(frame);
        return await r;
      } finally {
        asyncHandlers.delete(onLeave);
        removeFrame(frame);
      }
    },
  };
}

export interface ContextNamespace {
  get: <T>(key: string, opts?: ContextOptions) => UseContext<T>;
}

export function createNamespace<T = any>(defaultOpts: ContextOptions = {}) {
  const contexts: Record<string, UseContext<T>> = {};

  return {
    get(key: string, opts: ContextOptions = {}) {
      if (!contexts[key]) {
        contexts[key] = createContext({ ...defaultOpts, ...opts });
      }
      return contexts[key] as UseContext<T>;
    },
  };
}

/* eslint-disable */
const _globalThis = (
  typeof globalThis !== "undefined"
    ? globalThis
    : typeof self !== "undefined"
      ? self
      : typeof global !== "undefined"
        ? global
        : typeof window !== "undefined"
          ? window
          : {}
) as typeof globalThis;
/* eslint-enable */

const globalKey = "__unctx__";

export const defaultNamespace: ContextNamespace =
  (_globalThis as any)[globalKey] ||
  ((_globalThis as any)[globalKey] = createNamespace());

export const getContext: <T>(
  key: string,
  opts?: ContextOptions,
) => UseContext<T> = <T>(key: string, opts: ContextOptions = {}) =>
  defaultNamespace.get<T>(key, opts);

export const useContext: <T>(key: string, opts?: ContextOptions) => () => T = <
  T,
>(
  key: string,
  opts: ContextOptions = {},
) => getContext<T>(key, opts).use;

const asyncHandlersKey = "__unctx_async_handlers__";
const asyncHandlers: Set<OnAsyncLeave> =
  (_globalThis as any)[asyncHandlersKey] ||
  ((_globalThis as any)[asyncHandlersKey] = new Set());

type AsyncFunction<T> = () => Promise<T>;

export function executeAsync<T>(
  function_: AsyncFunction<T>,
): [Promise<T>, () => void] {
  const restores: OnAsyncRestore[] = [];
  for (const leaveHandler of asyncHandlers) {
    const restore = leaveHandler();
    if (restore) {
      restores.push(restore);
    }
  }
  const restore = () => {
    for (const restore of restores) {
      restore();
    }
  };
  let awaitable = function_();
  if (awaitable && typeof awaitable === "object" && "catch" in awaitable) {
    awaitable = awaitable.catch((error) => {
      restore();
      throw error;
    });
  }
  return [awaitable, restore];
}

export function withAsyncContext<T = any>(
  function_: AsyncFunction<T>,
  transformed?: boolean,
): AsyncFunction<T> {
  if (!transformed) {
    console.warn(
      "[unctx] `withAsyncContext` needs transformation for async context support in",
      function_,
      "\n",
      function_.toString(),
    );
  }
  return function_;
}
