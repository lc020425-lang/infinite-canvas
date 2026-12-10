import { PluginError } from "@infinite-canvas/shared/plugins";
import { useAssetStore, type Asset } from "@workbench/stores/use-asset-store";
import { uploadMediaFile } from "./file-storage";
import { imageBlobDimensions, readImageBlob, resolveImageInput, saveImageBlob } from "./image-storage";

type AssetDetails = Pick<Asset, "title" | "source" | "note"> & Partial<Pick<Asset, "coverUrl" | "metadata" | "folderId">>;

async function localImageData(file: Blob, signal?: AbortSignal) {
    const meta = await imageBlobDimensions(file, signal);
    signal?.throwIfAborted();
    const mimeType = file.type.startsWith("image/") ? file.type : "";
    return { width: meta.width ?? 0, height: meta.height ?? 0, mimeType, bytes: file.size };
}

export async function saveMediaAsset(source: Blob | string | null, kind: "image" | "video" | "audio", details: AssetDetails, signal?: AbortSignal, target?: Asset): Promise<string> {
    signal?.throwIfAborted();
    let data: Asset["data"];
    if (source === null) {
        if (!target || target.kind !== kind) throw new PluginError("PLUGIN_NOT_FOUND");
        data = target.data;
    } else if (kind === "image") {
        const input = typeof source === "string" ? await resolveImageInput(source, { signal }) : { blob: source };
        if ("blob" in input) {
            const meta = await localImageData(input.blob, signal);
            data = { ...meta, storageKey: await saveImageBlob(input.blob) };
        } else if ("external" in input) {
            const image = input.external;
            data = { dataUrl: image.url, storageKey: image.storageKey, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType };
        } else {
            const blob = await readImageBlob(input.storageKey, undefined, { signal });
            const meta = await localImageData(blob, signal);
            data = { ...meta, storageKey: input.storageKey };
        }
    } else {
        const media = await uploadMediaFile(source, kind, signal);
        data = typeof source === "string"
            ? { url: media.url, storageKey: media.storageKey, width: media.width || 0, height: media.height || 0, bytes: media.bytes, mimeType: media.mimeType }
            : { width: media.width ?? 0, height: media.height ?? 0, bytes: media.bytes, mimeType: media.mimeType, storageKey: media.storageKey };
    }
    signal?.throwIfAborted();
    const store = useAssetStore.getState();
    const next = { coverUrl: "", ...details, kind, data };
    if (!target) return store.addAsset(next);
    if (!store.assets.includes(target)) throw new PluginError("PLUGIN_CONFLICT");
    store.updateAsset(target.id, next);
    return target.id;
}
