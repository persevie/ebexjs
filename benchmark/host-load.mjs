import { cpus, loadavg } from "node:os";

// Host load is a diagnostic: it is recorded per process and never
// gates a window or a verdict.
export function hostSnapshot() {
    let idle = 0;
    let total = 0;
    for (const { times } of cpus()) {
        idle += times.idle;
        total += times.user + times.nice + times.sys + times.idle + times.irq;
    }
    return { idle, total };
}

/** Load average and CPU idle share since the previous snapshot. */
export function hostLoad(previous) {
    const current = hostSnapshot();
    const total = current.total - previous.total;
    return {
        current,
        host: {
            loadAverage1m: loadavg()[0],
            idleFraction:
                total > 0 ? (current.idle - previous.idle) / total : null,
        },
    };
}
