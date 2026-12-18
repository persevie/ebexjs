# Changelog

## 2.0.0 · 2026-12-18

A rewrite with a new API and no compatibility layer. 1.x is deprecated.

### Added

- `createEventBus<Events, AsyncEvents>()` with one typed event map; payloads
  of any type, `void` for events without data.
- `emitAsync` for events with asynchronous listeners: listeners run one after
  another and the Promise settles after the last one.
- `signal` option: an `AbortSignal` removes the subscription.
- Listener errors reach the publisher as one `AggregateError` that names the
  event.
- A limit of 64 nested synchronous deliveries per bus. The next `emit` throws
  a `RangeError` to the listener that called it.
- Exported types `EventBus`, `Listener` and `SubscriptionOptions`.
- Minified ESM and CommonJS builds with source maps and their own type
  declarations; `sideEffects: false`.

### Changed

- `emit` is synchronous and returns after every listener has returned.
- `on` and `once` take `(name, listener, options)` and return an unsubscribe
  function. Each registration is independent.
- Equal priorities run in registration order. Priority must be a safe integer.
- Event names must be nonempty and have no leading or trailing whitespace.
- Invalid input throws `TypeError` or `RangeError` before the bus changes.
- Requires Node.js 22.12 or a browser with `AbortSignal.any`.

### Removed

- The `EBEXJS` class and the `EBEXJS*` types.
- `off`, `hasListeners`, `use` and per-listener middleware.
- `needAwait` and the shared event queue.
- Logging of listener errors to the console.
