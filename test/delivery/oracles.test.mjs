import assert from "node:assert/strict";
import test from "node:test";
import { causes } from "./failures.mjs";
import { verifyTrace } from "./traces.mjs";

const depthRecord = [
    1,
    2,
    3,
    4,
    5,
    6,
    7,
    8,
    9,
    10,
    11,
    12,
    13,
    14,
    15,
    16,
    17,
    18,
    19,
    20,
    21,
    22,
    23,
    24,
    25,
    26,
    27,
    28,
    29,
    30,
    31,
    32,
    33,
    34,
    35,
    36,
    37,
    38,
    39,
    40,
    41,
    42,
    43,
    44,
    45,
    46,
    47,
    48,
    49,
    50,
    51,
    52,
    53,
    54,
    55,
    56,
    57,
    58,
    59,
    60,
    61,
    62,
    63,
    64,
    "other",
    "reject:65",
    "recovered",
];

const failedWhileBlockedRecord = [
    "healthy:start",
    "failing:start",
    "failing:throw",
    "failing:next",
    "failing:rejected",
];
const resumedDepthRecord = [
    "A:start",
    "A:end",
    "B:resume",
    ...depthRecord.slice(0, 63),
    "reject:64",
    "publisher:fulfilled",
    "recovered",
];
const clearAndResubscribeRecord = [
    "A:start:old",
    "Y",
    "D:new",
    "F:new",
    "M:new",
    "F:new",
    "E:new",
    "A:end:old",
    "done:old",
    "D:later",
    "M:later",
    "F:later",
    "E:later",
    "other:X",
];
const throwingOnceBlockedRecord = [
    "once:outer:count:1",
    "tail:nested",
    "nested:fulfilled",
];
const throwingOnceRecord = [
    ...throwingOnceBlockedRecord,
    "once:throw",
    "tail:outer",
    "outer:rejected",
    "tail:later",
];

const recordedTraces = [
    ["priority", ["D", "A", "B", "C", "E"]],
    ["resubscribe", ["D", "A", "C", "B", "E"]],
    ["nestedSync", ["A1", "Y", "A2", "B"]],
    ["blockedAsync", ["A:start"]],
    [
        "completedAsync",
        ["A:start", "A:end", "B:start", "B:end", "publisher:fulfilled"],
    ],
    ["independentStart", ["start:1", "start:2"]],
    ["independentSecond", ["start:1", "start:2", "end:2", "settled:2"]],
    [
        "independentDone",
        ["start:1", "start:2", "end:2", "settled:2", "end:1", "settled:1"],
    ],
    ["nestedAsync", ["A:start", "Y", "A:end", "B"]],
    ["isolatedFailureWhileBlocked", failedWhileBlockedRecord],
    [
        "isolatedFailureDone",
        [...failedWhileBlockedRecord, "healthy:end", "healthy:fulfilled"],
    ],
    ["resumedDepthBoundary", resumedDepthRecord],
    ["asyncThenGetter", ["A:start", "then:get", "B", "publisher:rejected"]],
    ["asyncThenableBlocked", ["A:start", "then:get", "then:call"]],
    [
        "asyncThenableDone",
        [
            "A:start",
            "then:get",
            "then:call",
            "then:resolve",
            "B",
            "publisher:fulfilled",
        ],
    ],
    ["depthBoundary", depthRecord],
    ["snapshotSync", ["A:outer", "A:inner", "C:inner", "A:next", "C:next"]],
    [
        "snapshotAsync",
        [
            "A:start:first",
            "A:end:first",
            "A:start:next",
            "A:end:next",
            "C:next",
        ],
    ],
    [
        "onceRace",
        [
            "A:1:start",
            "A:2:start",
            "A:2:end",
            "B:2",
            "done:2",
            "A:1:end",
            "done:1",
        ],
    ],
    ["activeAbort", ["A:start", "A:end", "C", "done"]],
    ["clearAndResubscribe", clearAndResubscribeRecord],
    ["throwingOnceBlocked", throwingOnceBlockedRecord],
    ["throwingOnce", throwingOnceRecord],
    ["asyncNames", ["a b", "__proto__", "42"]],
];

for (const [name, observed] of recordedTraces) {
    test(`replay ${name}`, () => verifyTrace(name, observed));
}

const invalidTraces = [
    ["permutation of equal priorities", "priority", ["D", "A", "C", "B", "E"]],
    [
        "publisher fulfilled at a closed barrier",
        "blockedAsync",
        ["A:start", "publisher:fulfilled"],
    ],
    [
        "sibling publisher fulfilled at a closed barrier",
        "independentSecond",
        ["start:1", "start:2", "end:2", "settled:2", "settled:1"],
    ],
    ["rejected the 64th start", "depthBoundary", depthRecord.toSpliced(63, 1)],
    [
        "accepted the 65th start",
        "depthBoundary",
        depthRecord.toSpliced(64, 0, 65),
    ],
    [
        "once ran for both concurrent publishers",
        "onceRace",
        [
            "A:1:start",
            "A:2:start",
            "A:2:end",
            "B:2",
            "done:2",
            "A:1:end",
            "B:1",
            "done:1",
        ],
    ],
    [
        "publisher at another name rejected while still blocked",
        "isolatedFailureWhileBlocked",
        [...failedWhileBlockedRecord, "healthy:rejected"],
    ],
    [
        "resumed listener allowed an extra synchronous entry",
        "resumedDepthBoundary",
        resumedDepthRecord.toSpliced(
            resumedDepthRecord.indexOf("reject:64"),
            0,
            64,
        ),
    ],
    [
        "async then getter was read twice",
        "asyncThenGetter",
        ["A:start", "then:get", "then:get", "B", "publisher:rejected"],
    ],
    [
        "next listener ran before the thenable settled",
        "asyncThenableBlocked",
        ["A:start", "then:get", "then:call", "B"],
    ],
    [
        "abort invoked the removed listener",
        "activeAbort",
        ["A:start", "A:end", "wrong B", "C", "done"],
    ],
    [
        "abort settled the publisher before its running listener finished",
        "activeAbort",
        ["A:start", "done", "A:end", "C"],
    ],
    [
        "new async registrations violated FIFO at equal priority",
        "clearAndResubscribe",
        clearAndResubscribeRecord.toSpliced(3, 2, "M:new", "F:new"),
    ],
    [
        "finishing the cleared pass removed the new generation",
        "clearAndResubscribe",
        clearAndResubscribeRecord.toSpliced(9, 4),
    ],
    [
        "once rejected its publisher before the barrier opened",
        "throwingOnceBlocked",
        [...throwingOnceBlockedRecord, "outer:rejected"],
    ],
    [
        "once rejection skipped the remaining listener",
        "throwingOnce",
        throwingOnceRecord.toSpliced(4, 1),
    ],
    [
        "async dispatch lost a valid literal event name",
        "asyncNames",
        ["a b", "42"],
    ],
];

for (const [description, name, observed] of invalidTraces) {
    test(`reject ${description}`, () => {
        assert.throws(() => verifyTrace(name, observed), {
            code: "ERR_ASSERTION",
            message: new RegExp(`^${name}\\b`),
            actual: observed,
        });
    });
}

test("reject replacement of the original async getter failure", () => {
    const original = new Error("async getter failure");
    const check = causes([original]);
    assert.equal(check(new AggregateError([original])), true);
    assert.throws(
        () => check(new AggregateError([new Error(original.message)])),
        {
            code: "ERR_ASSERTION",
            message: /^identity of cause 0\b/,
        },
    );
});
