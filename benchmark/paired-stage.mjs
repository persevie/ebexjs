import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sameWindowFields } from "./paired-evaluate.mjs";

/**
 * Claims the single stage 2 of a stage-1 timing or resource window. The plan comes from
 * the re-validated raw records, not from report.json. The exclusive lock rejects
 * a second stage 2, and a stage-2 window is never accepted as a base.
 */
export function claimStageTwo({ directory, output, header, remeasure }) {
    const raw = readFileSync(join(directory, "raw.jsonl"));
    const rows = raw.toString("utf8").trimEnd().split("\n").map(JSON.parse);
    assert.equal(
        rows[0]?.stage,
        1,
        "Stage 2 starts only from a stage-1 window",
    );
    for (const field of sameWindowFields) {
        assert.deepEqual(
            rows[0][field],
            header[field],
            `Stage 2 environment differs from stage 1: ${field}`,
        );
    }
    // remeasure() re-evaluates stage 1 and returns the cells to measure again.
    const cells = remeasure(rows);
    assert.ok(cells.size > 0, "Stage 1 passed: there is nothing to remeasure");
    writeFileSync(
        join(directory, "stage-2.lock"),
        `${JSON.stringify({ output, claimedAt: new Date().toISOString() })}\n`,
        { flag: "wx" },
    );
    return {
        directory,
        rows,
        rawSha256: createHash("sha256").update(raw).digest("hex"),
        cells,
    };
}
