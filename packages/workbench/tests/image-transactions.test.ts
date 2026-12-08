import assert from "node:assert/strict";
import { test } from "node:test";
import { CanvasNodeType } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { ReadonlyCanvasNode } from "@infinite-canvas/plugin-sdk";
import { buildImageSlotRemoval } from "../src/components/canvas/nodes/image-transactions";

function makeBatchNode(): ReadonlyCanvasNode {
    return {
        id: "node-1",
        type: CanvasNodeType.Image,
        title: "测试图",
        position: { x: 0, y: 0 },
        width: 320,
        height: 320,
        metadata: {
            count: 3,
            primaryImageId: "img-1",
            content: "https://example.com/1.png",
            storageKey: "k-1",
            status: "success",
            images: [
                { id: "img-1", status: "success", content: "https://example.com/1.png", storageKey: "k-1", naturalWidth: 1024, naturalHeight: 1024, bytes: 100, mimeType: "image/png" },
                { id: "img-2", status: "success", content: "https://example.com/2.png", storageKey: "k-2", naturalWidth: 1024, naturalHeight: 1024, bytes: 100, mimeType: "image/png" },
                { id: "img-3", status: "error", content: "", naturalWidth: 0, naturalHeight: 0, bytes: 0, mimeType: "", errorDetails: "failed" },
            ],
        },
    };
}

test("buildImageSlotRemoval removes target slot without overwriting node generation count", () => {
    const op = buildImageSlotRemoval(makeBatchNode(), "img-3");
    assert.equal(op.type, "update_node");
    assert.equal(op.metadata?.images?.length, 2);
    assert.equal("count" in (op.metadata ?? {}), false, "must not overwrite configured metadata.count");
    assert.equal(op.metadata?.primaryImageId, undefined);
});

test("buildImageSlotRemoval rotates primaryImageId when primary slot is deleted while keeping count untouched", () => {
    const op = buildImageSlotRemoval(makeBatchNode(), "img-1");
    assert.equal(op.type, "update_node");
    assert.equal(op.metadata?.images?.length, 2);
    assert.equal(op.metadata?.primaryImageId, "img-2");
    assert.equal(op.metadata?.storageKey, "k-2");
    assert.equal("count" in (op.metadata ?? {}), false);
});
