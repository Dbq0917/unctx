import { describe, it, expect, vi } from "vitest";
import { createContext, withAsyncContext } from "../src/index.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const noop = () => {};

describe("callAsync", () => {
  it("call and use", async () => {
    const context = createContext();
    expect(context.tryUse()).toBe(null);

    const result = await Promise.all([
      context.callAsync("A", async () => {
        expect(context.use()).toBe("A");
        await sleep(1);
        expect(context.use()).toBe("A");
        return context.use();
      }),
      context.callAsync("B", async () => {
        expect(context.use()).toBe("B");
        await sleep(1);
        expect(context.use()).toBe("B");
        return context.use();
      }),
      context.callAsync("C", async () => {
        await sleep(5);
        expect(context.use()).toBe("C");
        return context.use();
      }),
    ]);

    expect(result).toEqual(["A", "B", "C"]);
  });

  it("non transformed should unset context", async () => {
    const context = createContext();
    const _callAsync = context.callAsync; // Skip transform
    await _callAsync("A", async () => {
      expect(context.tryUse()).toBe("A");
      await sleep(1);
      expect(context.tryUse()).toBe(null);
    });
  });

  it("withAsyncContext", async () => {
    const context = createContext();
    const _callAsync = context.callAsync; // Skip transform
    await _callAsync(
      "A",
      withAsyncContext(async () => {
        expect(context.use()).toBe("A");
        await sleep(1);
        expect(context.use()).toBe("A");
      }),
    );
  });

  it("withAsyncContext + try/catch", async () => {
    const context = createContext();
    const _callAsync = context.callAsync; // Skip transform

    const promise = async () => {
      await sleep(1);
      throw new Error("error");
    };
    await _callAsync(
      "A",
      withAsyncContext(async () => {
        expect(context.use()).toBe("A");
        try {
          await promise();
        } catch {
          // ignore
        }
        expect(context.use()).toBe("A");
      }),
    );
  });

  it("withAsyncContext (not transformed)", async () => {
    const context = createContext();
    const _callAsync = context.callAsync; // Skip transform
    const _withAsyncContext = withAsyncContext;

    const _warn = console.warn;

    console.warn = vi.fn();
    await _callAsync(
      "A",
      _withAsyncContext(async () => {
        expect(context.use()).toBe("A");
        await sleep(1);
        expect(context.tryUse()).toBe(null);
      }),
    );

    expect(console.warn).toHaveBeenCalledOnce();

    console.warn = _warn;
  });

  it("expression-bodied arrow restores context and returns value", async () => {
    const context = createContext();
    const result = await context.callAsync(
      "A",
      async () => (await sleep(1).then(() => "x")) + context.use(),
    );
    expect(result).toBe("xA");
  });

  it("withAsyncContext + expression-bodied arrow", async () => {
    const context = createContext();
    const _callAsync = context.callAsync; // Skip transform
    const result = await _callAsync(
      "A",
      withAsyncContext(
        async () => (await sleep(1).then(() => "x")) + context.use(),
      ),
    );
    expect(result).toBe("xA");
  });

  it("await but no async fn", async () => {
    const context = createContext();
    await context.callAsync("A", async () => {
      expect(context.use()).toBe("A");
      await noop();
      expect(context.use()).toBe("A");
      await Promise.resolve();
      expect(context.use()).toBe("A");
      return context.use();
    });
  });

  it("nested callAsync restores the outer context after the inner scope exits", async () => {
    type RequestContext = { tenant: string; traceId: string };
    const context = createContext<RequestContext>();
    const events: string[] = [];

    // Gate the inner scope so the outer reaches an await while the inner
    // frame is still open: the two nested scopes overlap concurrently.
    let releaseInner: () => void = () => {};
    const innerGate = new Promise<void>((resolve) => {
      releaseInner = resolve;
    });

    await context.callAsync(
      { tenant: "tenant-outer", traceId: "trace-outer" },
      async () => {
        expect(context.use().tenant).toBe("tenant-outer");
        events.push(`outer:enter:${context.use().traceId}`);

        const inner = context.callAsync(
          { tenant: "tenant-inner", traceId: "trace-inner" },
          async () => {
            events.push(`inner:enter:${context.use().traceId}`);
            await innerGate;
            events.push(`inner:resume:${context.tryUse()?.traceId}`);
            return context.use();
          },
        );

        // Outer checkpoint while the inner scope is still running.
        await Promise.resolve();
        events.push(`outer:mid:${context.tryUse()?.traceId}`);

        releaseInner();
        await inner;

        // After the inner scope fully exits, the outer request context (and
        // its trace id) must be back, including across another await.
        events.push(`outer:after-inner:${context.tryUse()?.traceId}`);
        await Promise.resolve();
        events.push(`outer:final:${context.use().traceId}`);
      },
    );

    expect(events).toEqual([
      "outer:enter:trace-outer",
      "inner:enter:trace-inner",
      "outer:mid:trace-outer",
      "inner:resume:trace-inner",
      "outer:after-inner:trace-outer",
      "outer:final:trace-outer",
    ]);
    expect(context.tryUse()).toBe(null);
  });

  it("nested callAsync throwing exits rolls back to the outer context", async () => {
    type RequestContext = { tenant: string; traceId: string };
    const context = createContext<RequestContext>();
    const events: string[] = [];

    await context.callAsync(
      { tenant: "tenant-outer", traceId: "trace-outer" },
      async () => {
        await Promise.resolve();
        events.push(`outer:before:${context.use().traceId}`);

        try {
          await context.callAsync(
            { tenant: "tenant-inner", traceId: "trace-inner" },
            async () => {
              await Promise.resolve();
              events.push(`inner:before-throw:${context.use().traceId}`);
              throw new Error("inner boom");
            },
          );
        } catch (error) {
          events.push(`outer:caught:${(error as Error).message}`);
        }

        // The failed inner frame must be unwound and the outer frame restored.
        events.push(`outer:after-throw:${context.tryUse()?.traceId}`);
        await Promise.resolve();
        events.push(`outer:final:${context.use().traceId}`);
      },
    );

    expect(events).toEqual([
      "outer:before:trace-outer",
      "inner:before-throw:trace-inner",
      "outer:caught:inner boom",
      "outer:after-throw:trace-outer",
      "outer:final:trace-outer",
    ]);
    expect(context.tryUse()).toBe(null);
  });
});
