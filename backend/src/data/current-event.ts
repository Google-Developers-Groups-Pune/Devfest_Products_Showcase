/**
 * Several stores are built for one event day, but the day only exists once the first session
 * is opened, and changes after `event:reset`. This builds the store for the current day on
 * each call.
 */

/** Matches no document, so reads before the first session find nothing. */
export const NO_EVENT = 'none';

export function forCurrentEvent<T extends object>(
  make: (eventId: string) => T,
  currentEventId: () => Promise<string | undefined>,
): T {
  // Every method of the wrapped stores returns a promise, so each can look the day up first.
  return new Proxy({} as T, {
    get:
      (_target, method) =>
      async (...args: unknown[]) => {
        const store = make((await currentEventId()) ?? NO_EVENT);
        const call = store[method as keyof T] as (...a: unknown[]) => unknown;
        return call.apply(store, args);
      },
  });
}
