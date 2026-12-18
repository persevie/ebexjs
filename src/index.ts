/** Options of one registration made by `on` or `once`. */
export type SubscriptionOptions = {
    /** Higher runs earlier; equal priority keeps registration order. Default 0. */
    priority?: number | undefined;
    /** Removes the registration when the signal aborts. */
    signal?: AbortSignal | undefined;
};

type IsVoid<T> = 0 extends 1 & T
    ? false
    : [T] extends [void]
      ? [void] extends [T]
          ? true
          : false
      : false;

type Payload<T> = Exclude<T, void> | (undefined extends T ? undefined : never);

/** A listener for an event whose map entry is `T`. */
export type Listener<T> = (data: Payload<T>) => void;

type Args<Events, Names extends keyof Events> = {
    [Name in Names]: IsVoid<Events[Name]> extends true
        ? [name: Name]
        : [name: Name, data: Payload<Events[Name]>];
}[Names];

type Register<Events, AsyncEvents extends keyof Events> = <
    Name extends keyof Events & string,
    Result,
>(
    name: Name,
    listener: (
        data: Payload<Events[Name]>,
    ) => Result &
        ([Name] extends [AsyncEvents]
            ? unknown
            : Extract<Result, PromiseLike<unknown>> extends never
              ? unknown
              : never),
    options?: SubscriptionOptions,
) => () => void;

/**
 * An event bus for the event map `Events`. Events named in `AsyncEvents`
 * may have asynchronous listeners and are published with `emitAsync`.
 */
export type EventBus<
    Events,
    // Invariant: a bus with asynchronous events must not pass for one without
    // them, nor the reverse. The compiler does not infer this from the methods.
    in out AsyncEvents extends keyof Events & string = never,
> = {
    on: Register<Events, AsyncEvents>;
    once: Register<Events, AsyncEvents>;
    emit(
        ...args: Args<Events, Exclude<keyof Events & string, AsyncEvents>>
    ): void;
    emitAsync(...args: Args<Events, keyof Events & string>): Promise<void>;
    clear(name?: keyof Events & string): void;
    listenerCount(name?: keyof Events & string): number;
};

type Callback = (data: unknown) => unknown;
type Registration = {
    listener: Callback | undefined;
    priority: number;
    once: boolean;
    owner: Registrations | undefined;
    follower: Follower | undefined;
};
type Follower = {
    signal: AbortSignal;
    members: Set<Registration>;
    stop: () => void;
};
type Registrations = {
    name: string;
    registry: Map<string, Registrations>;
    entries: Registration[];
    size: number;
    signaled: number;
    readers: number;
};

const maxSyncDepth = 64;
// Shared, so that subscribing without options allocates nothing extra.
const noOptions: SubscriptionOptions = {};

const followers = new WeakMap<AbortSignal, Follower>();

// All registrations of one source share one private dependent signal and one
// listener: Node 22 keeps every dependent signal until its source is released.
function follow(source: AbortSignal): Follower {
    let follower = followers.get(source);
    if (follower === undefined) {
        const members = new Set<Registration>();
        follower = {
            signal: AbortSignal.any([source]),
            members,
            stop: (): void => members.forEach(stopRegistration),
        };
        followers.set(source, follower);
    }
    return follower;
}

function validateName(name: string): void {
    if (typeof name !== "string" || name === "" || name.trim() !== name) {
        throw new TypeError("Event name must be a nonempty trimmed string");
    }
}

function noop(): void {}

function listenersFailed(name: string, errors: unknown[]): AggregateError {
    return new AggregateError(
        errors,
        `Event listeners failed: ${JSON.stringify(name)}`,
    );
}

function checkSyncResult(result: unknown): void {
    const then = (result as { then?: unknown } | null | undefined)?.then;
    if (typeof then !== "function") {
        return;
    }
    // Adopting the thenable observes its rejection, so none is left unhandled.
    void Promise.resolve(result).then(noop, noop);
    throw new TypeError("Synchronous listener returned a thenable", {
        cause: result,
    });
}

// Does nothing for a registration that is already retired.
function deactivate(registration: Registration): void {
    const { owner, follower } = registration;
    if (owner === undefined) {
        return;
    }
    registration.listener = undefined;
    registration.owner = undefined;
    registration.follower = undefined;
    if (--owner.size === 0 && owner.registry.get(owner.name) === owner) {
        owner.registry.delete(owner.name);
    }
    if (follower !== undefined) {
        owner.signaled--;
        follower.members.delete(registration);
        if (follower.members.size === 0) {
            follower.signal.removeEventListener("abort", follower.stop);
        }
    }
}

function clearRegistrations(registrations: Registrations): void {
    registrations.entries.forEach(deactivate);
    registrations.entries = [];
}

// At most one retired slot per live entry; otherwise a copy without them.
function trimmed({ entries, size }: Registrations): Registration[] {
    return entries.length > size * 2
        ? entries.filter((entry) => entry.listener !== undefined)
        : entries;
}

function compact(registrations: Registrations): void {
    if (registrations.readers === 0) {
        registrations.entries = trimmed(registrations);
    }
}

// A function of its own, so the handle retains only the registration.
function stopHandle(registration: Registration): () => void {
    return (): void => {
        stopRegistration(registration);
    };
}

function stopRegistration(registration: Registration): void {
    const { owner } = registration;
    if (owner !== undefined) {
        deactivate(registration);
        if (owner.size !== 0) {
            compact(owner);
        }
    }
}

/** Creates an independent event bus. */
export function createEventBus<
    Events,
    AsyncEvents extends keyof Events & string = never,
>(): EventBus<Events, AsyncEvents> {
    const registry = new Map<string, Registrations>();
    let syncDepth = 0;

    function register(
        name: string,
        listener: Callback,
        options: SubscriptionOptions = noOptions,
        once: boolean,
    ): () => void {
        validateName(name);
        if (typeof listener !== "function") {
            throw new TypeError("Listener must be a function");
        }
        if (
            options === null ||
            typeof options !== "object" ||
            Array.isArray(options)
        ) {
            throw new TypeError("Subscription options must be an object");
        }
        const { priority = 0, signal: source } = options;
        if (typeof priority !== "number") {
            throw new TypeError("Priority must be a number");
        }
        if (!Number.isSafeInteger(priority)) {
            throw new RangeError("Priority must be a safe integer");
        }
        // The platform getter rejects objects that only look like a signal.
        if (
            source !== undefined &&
            Reflect.get(AbortSignal.prototype, "aborted", source)
        ) {
            return noop;
        }

        const current = registry.get(name);
        const registration: Registration = {
            listener,
            priority,
            once,
            owner: undefined,
            follower: undefined,
        };
        const registrations = current ?? {
            name,
            registry,
            entries: [registration],
            size: 0,
            signaled: 0,
            readers: 0,
        };
        registration.owner = registrations;
        if (source !== undefined) {
            const follower = follow(source);
            follower.signal.addEventListener("abort", follower.stop);
            follower.members.add(registration);
            registration.follower = follower;
            registrations.signaled++;
        }

        if (current !== undefined) {
            let entries = trimmed(current);
            // Active passes keep their array unchanged.
            if (current.readers !== 0 && entries === current.entries) {
                entries = entries.slice();
            }
            let index = entries.length;
            while (index > 0 && entries[index - 1].priority < priority) {
                index--;
            }
            if (index === entries.length) {
                entries.push(registration);
            } else {
                entries.splice(index, 0, registration);
            }
            current.entries = entries;
        }
        registrations.size++;
        if (current === undefined) {
            registry.set(name, registrations);
        }
        return stopHandle(registration);
    }

    const on: Register<Events, AsyncEvents> = (
        name,
        listener,
        options,
    ): (() => void) => register(name, listener as Callback, options, false);

    const once: Register<Events, AsyncEvents> = (
        name,
        listener,
        options,
    ): (() => void) => register(name, listener as Callback, options, true);

    function activeCount(registrations: Registrations): number {
        if (registrations.signaled > 0) {
            // The source's abort event can reenter before the dependent signal dispatches.
            for (const entry of registrations.entries) {
                if (entry.follower?.signal.aborted) {
                    deactivate(entry);
                }
            }
            compact(registrations);
        }
        return registrations.size;
    }

    const listenerCount: EventBus<Events, AsyncEvents>["listenerCount"] = (
        name,
    ): number => {
        if (name !== undefined) {
            validateName(name);
            const current = registry.get(name);
            return current === undefined ? 0 : activeCount(current);
        }
        let count = 0;
        for (const current of registry.values()) {
            count += activeCount(current);
        }
        return count;
    };

    const clear: EventBus<Events, AsyncEvents>["clear"] = (name): void => {
        if (name === undefined) {
            for (const current of registry.values()) {
                clearRegistrations(current);
            }
        } else {
            validateName(name);
            const current = registry.get(name);
            if (current !== undefined) {
                clearRegistrations(current);
            }
        }
    };

    const emit: EventBus<Events, AsyncEvents>["emit"] = (
        name: string,
        data?: unknown,
    ): void => {
        // Validating only on a miss makes V8 discard the optimized code when the
        // first event without listeners arrives.
        validateName(name);
        const current = registry.get(name);
        if (current === undefined) {
            return;
        }
        if (syncDepth === maxSyncDepth) {
            if (activeCount(current) === 0) {
                return;
            }
            throw new RangeError("Synchronous event delivery depth exceeded");
        }
        const { entries } = current;
        let errors: unknown[] | undefined;
        syncDepth++;
        current.readers++;
        try {
            for (let index = 0; index < entries.length; index++) {
                const entry = entries[index];
                const listener = entry.listener;
                if (listener === undefined) {
                    continue;
                }
                const aborted = entry.follower?.signal.aborted;
                if (aborted || entry.once) {
                    deactivate(entry);
                    if (aborted) {
                        continue;
                    }
                }
                try {
                    checkSyncResult(listener(data));
                } catch (error) {
                    (errors ??= []).push(error);
                }
            }
        } finally {
            syncDepth--;
            current.readers--;
            compact(current);
        }
        if (errors !== undefined) {
            throw listenersFailed(name, errors);
        }
    };

    const emitAsync: EventBus<Events, AsyncEvents>["emitAsync"] = async (
        name: string,
        data?: unknown,
    ): Promise<void> => {
        validateName(name);
        const current = registry.get(name);
        if (current === undefined) {
            return;
        }
        if (syncDepth === maxSyncDepth) {
            if (activeCount(current) === 0) {
                return;
            }
            throw new RangeError("Synchronous event delivery depth exceeded");
        }
        const { entries } = current;
        let errors: unknown[] | undefined;
        current.readers++;
        try {
            for (let index = 0; index < entries.length; index++) {
                const entry = entries[index];
                const listener = entry.listener;
                if (listener === undefined) {
                    continue;
                }
                const aborted = entry.follower?.signal.aborted;
                if (aborted || entry.once) {
                    deactivate(entry);
                    if (aborted) {
                        continue;
                    }
                }
                try {
                    let result: unknown;
                    syncDepth++;
                    try {
                        result = listener(data);
                    } finally {
                        syncDepth--;
                    }
                    await result;
                } catch (error) {
                    (errors ??= []).push(error);
                }
            }
        } finally {
            current.readers--;
            compact(current);
        }
        if (errors !== undefined) {
            throw listenersFailed(name, errors);
        }
    };

    return { on, once, emit, emitAsync, clear, listenerCount };
}
