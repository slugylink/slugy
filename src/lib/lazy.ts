/**
 * Deferred SDK singletons.
 *
 * Next.js imports every route module while collecting page data during
 * `next build`. Module-scope SDK construction (`new Resend(key)`,
 * `new Redis({ ... })`, `neon(url)`) therefore runs inside the build and aborts
 * it whenever a secret is absent — which is the normal case on CI runners
 * (Cloudflare Workers Builds, GitHub Actions), where only the public build
 * variables exist.
 *
 * These helpers keep the import surface identical (`resend.emails.send(...)`,
 * `redis.get(...)`, tagged templates like ``sql`...` ``) but construct the real
 * client on first use, so a missing credential fails at request time with the
 * factory's message instead of killing the build.
 */

/** Lazy proxy for an object/class instance (Redis, Resend, SDK clients). */
export function lazyObject<T extends object>(factory: () => T): T {
  let value: T | undefined;
  const resolve = () => (value ??= factory());

  return new Proxy({} as T, {
    get(_target, prop) {
      const instance = resolve() as Record<PropertyKey, unknown>;
      const member = Reflect.get(instance, prop, instance);
      // Bind methods to the real instance so `this` stays correct.
      return typeof member === "function"
        ? (member as (...args: unknown[]) => unknown).bind(instance)
        : member;
    },
    set(_target, prop, next) {
      return Reflect.set(resolve(), prop, next);
    },
    has(_target, prop) {
      return Reflect.has(resolve(), prop);
    },
    // Keep `instanceof` working for libraries that check it internally.
    getPrototypeOf() {
      return Reflect.getPrototypeOf(resolve());
    },
  });
}

/** Lazy proxy for a callable (e.g. Neon's tagged-template `sql` function). */
export function lazyFunction<T>(factory: () => T): T {
  let value: T | undefined;
  const resolve = () => (value ??= factory());

  return new Proxy(() => undefined, {
    apply(_target, _thisArg, args) {
      return (resolve() as unknown as (...a: unknown[]) => unknown)(...args);
    },
    get(_target, prop) {
      const instance = resolve() as unknown as Record<PropertyKey, unknown>;
      const member = Reflect.get(instance, prop, instance);
      return typeof member === "function"
        ? (member as (...args: unknown[]) => unknown).bind(instance)
        : member;
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(resolve() as object);
    },
  }) as unknown as T;
}
