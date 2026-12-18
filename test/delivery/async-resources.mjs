import { AsyncLocalStorage, createHook } from "node:async_hooks";
import assert from "node:assert/strict";

export function observeResources() {
    const scope = new AsyncLocalStorage();
    const unresolved = new Set();
    const taskTypes = new Set();
    const hook = createHook({
        init(id, type) {
            if (scope.getStore() !== true) return;
            if (type === "PROMISE") unresolved.add(id);
            else taskTypes.add(type);
        },
        promiseResolve(id) {
            unresolved.delete(id);
        },
    }).enable();
    return {
        run: (call) => scope.run(true, call),
        outside: (call) => scope.exit(call),
        assertTasks: (context) =>
            assert.deepEqual([...taskTypes], [], `${context}: extra tasks`),
        assertPending: (context) =>
            assert.ok(
                unresolved.size > 0,
                `${context}: no blocked Promise resource observed`,
            ),
        assertDrained: (context) =>
            assert.equal(
                unresolved.size,
                0,
                `${context}: bus Promise resources after drain`,
            ),
        close() {
            hook.disable();
            scope.disable();
        },
    };
}
