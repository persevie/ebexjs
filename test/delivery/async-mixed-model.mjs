export function createModel(names) {
    const active = new Map();
    const aborted = new Set();
    const pending = new Map();
    const calls = [];
    const outcomes = [];

    function advance(publication) {
        while (publication.position < publication.candidates.length) {
            const id = publication.candidates[publication.position++];
            const entry = active.get(id);
            if (entry === undefined) continue;
            if (entry.once) active.delete(id);
            calls.push([publication.id, id]);

            if (
                publication.op === "emit-async" &&
                (entry.behavior === "await" || entry.behavior === "reject")
            ) {
                publication.waiting = entry;
                pending.set(publication.id, publication);
                return;
            }
            if (entry.behavior === "throw") publication.errors.push(id);
        }

        pending.delete(publication.id);
        outcomes.push({ id: publication.id, errors: publication.errors });
    }

    function apply(command) {
        switch (command.op) {
            case "subscribe":
                if (!aborted.has(command.signal))
                    active.set(command.id, command);
                break;
            case "stop":
                active.delete(command.id);
                break;
            case "abort":
                aborted.add(command.signal);
                for (const [id, entry] of active) {
                    if (entry.signal === command.signal) active.delete(id);
                }
                break;
            case "clear":
                for (const [id, entry] of active) {
                    if (
                        command.name === undefined ||
                        entry.name === command.name
                    )
                        active.delete(id);
                }
                break;
            case "emit":
            case "emit-async": {
                const candidates = [...active.values()]
                    .filter((entry) => entry.name === command.name)
                    .sort((a, b) => b.priority - a.priority || a.id - b.id)
                    .map((entry) => entry.id);
                advance({ ...command, candidates, position: 0, errors: [] });
                break;
            }
            case "release": {
                const publication = pending.get(command.id);
                if (publication.waiting.behavior === "reject")
                    publication.errors.push(publication.waiting.id);
                advance(publication);
                break;
            }
        }
        return {
            calls: calls.splice(0),
            outcomes: outcomes.splice(0),
            counts: [
                ...names.map(
                    (name) =>
                        [...active.values()].filter(
                            (entry) => entry.name === name,
                        ).length,
                ),
                active.size,
            ],
        };
    }

    return {
        apply,
        pendingIds: () => [...pending.keys()],
        waitingFor: (id) => pending.get(id)?.waiting.id,
    };
}
