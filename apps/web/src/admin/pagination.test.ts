import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPageItems } from "./PaginationBar";

test("buildPageItems returns sequential pages when totalPages <= 7", () => {
    assert.deepEqual(buildPageItems(1, 1), [1]);
    assert.deepEqual(buildPageItems(2, 5), [1, 2, 3, 4, 5]);
    assert.deepEqual(buildPageItems(7, 7), [1, 2, 3, 4, 5, 6, 7]);
});

test("buildPageItems renders bounded ellipses for large page counts", () => {
    assert.deepEqual(buildPageItems(1, 20), [1, 2, 3, 4, 5, "ellipsis-right", 20]);
    assert.deepEqual(buildPageItems(2, 20), [1, 2, 3, 4, 5, "ellipsis-right", 20]);
    assert.deepEqual(buildPageItems(4, 20), [1, 2, 3, 4, 5, "ellipsis-right", 20]);
    assert.deepEqual(buildPageItems(10, 20), [1, "ellipsis-left", 9, 10, 11, "ellipsis-right", 20]);
    assert.deepEqual(buildPageItems(17, 20), [1, "ellipsis-left", 16, 17, 18, 19, 20]);
    assert.deepEqual(buildPageItems(19, 20), [1, "ellipsis-left", 16, 17, 18, 19, 20]);
    assert.deepEqual(buildPageItems(20, 20), [1, "ellipsis-left", 16, 17, 18, 19, 20]);
});

test("buildPageItems handles boundary transition at totalPages = 8 cleanly", () => {
    assert.deepEqual(buildPageItems(4, 8), [1, 2, 3, 4, 5, "ellipsis-right", 8]);
    assert.deepEqual(buildPageItems(5, 8), [1, "ellipsis-left", 4, 5, 6, 7, 8]);
});

test("buildPageItems clamps invalid or out-of-range page and totalPages inputs", () => {
    assert.deepEqual(buildPageItems(0, 0), [1]);
    assert.deepEqual(buildPageItems(-3, 20), [1, 2, 3, 4, 5, "ellipsis-right", 20]);
    assert.deepEqual(buildPageItems(999, 20), [1, "ellipsis-left", 16, 17, 18, 19, 20]);
    assert.deepEqual(buildPageItems(Number.NaN, 12), [1, 2, 3, 4, 5, "ellipsis-right", 12]);
});
