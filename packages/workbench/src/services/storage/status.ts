import { StorageError, toStorageError, type StorageErrorCode } from "@infinite-canvas/shared/storage-data";

let error: StorageError | null = null;
const listeners = new Set<() => void>();
export function reportStorageError(reason: unknown) {
    error = toStorageError(reason);
    listeners.forEach((listener) => listener());
}
export function clearStorageError(code?: StorageErrorCode) {
    if (!error || (code && error.code !== code)) return;
    error = null;
    listeners.forEach((listener) => listener());
}
export function getStorageError() { return error; }
export function subscribeStorageError(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
