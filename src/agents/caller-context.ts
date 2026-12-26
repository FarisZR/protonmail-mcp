import { AsyncLocalStorage } from "async_hooks";
export interface CallerContext {
  clientId: string;
  clientName: string;
  ip?: string;
}

const storage = new AsyncLocalStorage<CallerContext>();

export function runWithCaller<T>(ctx: CallerContext, fn: () => T | Promise<T>): T | Promise<T> {
  return storage.run(ctx, fn);
}

export function currentCaller(): CallerContext | undefined {
  return storage.getStore();
}
