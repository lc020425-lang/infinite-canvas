// Runtime polyfills for older mobile browsers (e.g. iOS 16 Safari, Chromium 100-115 WebViews / HeyTapBrowser).

function createDOMException(message: string, name: string): Error {
    if (typeof DOMException === "function") {
        try {
            return new DOMException(message, name);
        } catch {
            // Fall through to standard Error
        }
    }
    const error = new Error(message);
    error.name = name;
    return error;
}

function getAbortReason(signal: AbortSignal): unknown {
    if ("reason" in signal && signal.reason !== undefined) {
        return signal.reason;
    }
    return createDOMException("This operation was aborted.", "AbortError");
}

if (typeof AbortSignal !== "undefined" && typeof AbortController !== "undefined") {
    if (typeof AbortSignal.prototype.throwIfAborted !== "function") {
        Object.defineProperty(AbortSignal.prototype, "throwIfAborted", {
            configurable: true,
            writable: true,
            value: function throwIfAborted(this: AbortSignal): void {
                if (this.aborted) {
                    throw getAbortReason(this);
                }
            },
        });
    }

    if (typeof AbortSignal.abort !== "function") {
        Object.defineProperty(AbortSignal, "abort", {
            configurable: true,
            writable: true,
            value: function abort(reason?: unknown): AbortSignal {
                const controller = new AbortController();
                if (arguments.length > 0) {
                    controller.abort(reason);
                } else {
                    controller.abort();
                }
                return controller.signal;
            },
        });
    }

    if (typeof AbortSignal.timeout !== "function") {
        Object.defineProperty(AbortSignal, "timeout", {
            configurable: true,
            writable: true,
            value: function timeout(milliseconds: number): AbortSignal {
                const ms = Number(milliseconds);
                if (!Number.isFinite(ms) || ms < 0) {
                    throw new TypeError("Failed to execute 'timeout' on 'AbortSignal': Value is outside the valid range.");
                }
                const controller = new AbortController();
                setTimeout(() => {
                    controller.abort(createDOMException("The operation timed out.", "TimeoutError"));
                }, ms);
                return controller.signal;
            },
        });
    }

    if (typeof AbortSignal.any !== "function") {
        Object.defineProperty(AbortSignal, "any", {
            configurable: true,
            writable: true,
            value: function any(signals: Iterable<AbortSignal>): AbortSignal {
                const list = Array.from(signals);
                const controller = new AbortController();
                const unique: AbortSignal[] = [];

                for (const signal of list) {
                    if (!signal || typeof signal !== "object" || typeof signal.addEventListener !== "function") {
                        throw new TypeError("Failed to execute 'any' on 'AbortSignal': Failed to convert value to 'AbortSignal'.");
                    }
                    if (signal.aborted) {
                        controller.abort(getAbortReason(signal));
                        return controller.signal;
                    }
                    if (!unique.includes(signal)) {
                        unique.push(signal);
                    }
                }

                if (unique.length === 0) {
                    return controller.signal;
                }

                const handlers: Array<{ signal: AbortSignal; listener: () => void }> = [];
                const cleanup = () => {
                    for (const entry of handlers) {
                        entry.signal.removeEventListener("abort", entry.listener);
                    }
                    handlers.length = 0;
                };

                for (const signal of unique) {
                    const listener = () => {
                        cleanup();
                        controller.abort(getAbortReason(signal));
                    };
                    handlers.push({ signal, listener });
                    signal.addEventListener("abort", listener, { once: true });
                }

                return controller.signal;
            },
        });
    }
}

if (typeof Promise.withResolvers !== "function") {
    Object.defineProperty(Promise, "withResolvers", {
        configurable: true,
        writable: true,
        value: function withResolvers<T>(this: PromiseConstructor) {
            let resolve!: (value: T | PromiseLike<T>) => void;
            let reject!: (reason?: unknown) => void;
            const promise = new this<T>((res, rej) => {
                resolve = res;
                reject = rej;
            });
            return { promise, resolve, reject };
        },
    });
}

if (typeof URL !== "undefined" && typeof URL.canParse !== "function") {
    Object.defineProperty(URL, "canParse", {
        configurable: true,
        writable: true,
        value: function canParse(url: string, base?: string): boolean {
            try {
                new URL(url, base);
                return true;
            } catch {
                return false;
            }
        },
    });
}

if (typeof Array.prototype.toReversed !== "function") {
    Object.defineProperty(Array.prototype, "toReversed", {
        configurable: true,
        writable: true,
        value: function toReversed<T>(this: T[]): T[] {
            return Array.from(this).reverse();
        },
    });
}

if (typeof Array.prototype.toSorted !== "function") {
    Object.defineProperty(Array.prototype, "toSorted", {
        configurable: true,
        writable: true,
        value: function toSorted<T>(this: T[], compareFn?: (a: T, b: T) => number): T[] {
            return Array.from(this).sort(compareFn);
        },
    });
}

if (typeof Array.prototype.toSpliced !== "function") {
    Object.defineProperty(Array.prototype, "toSpliced", {
        configurable: true,
        writable: true,
        value: function toSpliced<T>(this: T[], start: number, deleteCount?: number, ...items: T[]): T[] {
            const copy = Array.from(this);
            if (arguments.length <= 1) {
                copy.splice(start);
            } else {
                copy.splice(start, deleteCount ?? 0, ...items);
            }
            return copy;
        },
    });
}

if (typeof Array.prototype.with !== "function") {
    Object.defineProperty(Array.prototype, "with", {
        configurable: true,
        writable: true,
        value: function withAt<T>(this: T[], index: number, value: T): T[] {
            const copy = Array.from(this);
            const len = copy.length;
            const relativeIndex = Math.trunc(Number(index)) || 0;
            const actualIndex = relativeIndex < 0 ? len + relativeIndex : relativeIndex;
            if (actualIndex < 0 || actualIndex >= len) {
                throw new RangeError("Invalid index");
            }
            copy[actualIndex] = value;
            return copy;
        },
    });
}

if (typeof Array.prototype.findLast !== "function") {
    Object.defineProperty(Array.prototype, "findLast", {
        configurable: true,
        writable: true,
        value: function findLast<T>(this: T[], predicate: (value: T, index: number, obj: T[]) => unknown, thisArg?: unknown): T | undefined {
            for (let i = this.length - 1; i >= 0; i--) {
                const value = this[i];
                if (predicate.call(thisArg, value, i, this)) {
                    return value;
                }
            }
            return undefined;
        },
    });
}

if (typeof Array.prototype.findLastIndex !== "function") {
    Object.defineProperty(Array.prototype, "findLastIndex", {
        configurable: true,
        writable: true,
        value: function findLastIndex<T>(this: T[], predicate: (value: T, index: number, obj: T[]) => unknown, thisArg?: unknown): number {
            for (let i = this.length - 1; i >= 0; i--) {
                if (predicate.call(thisArg, this[i], i, this)) {
                    return i;
                }
            }
            return -1;
        },
    });
}

if (typeof Array.prototype.at !== "function") {
    Object.defineProperty(Array.prototype, "at", {
        configurable: true,
        writable: true,
        value: function at<T>(this: T[], index: number): T | undefined {
            const len = this.length;
            const relativeIndex = Math.trunc(Number(index)) || 0;
            const actualIndex = relativeIndex < 0 ? len + relativeIndex : relativeIndex;
            if (actualIndex < 0 || actualIndex >= len) {
                return undefined;
            }
            return this[actualIndex];
        },
    });
}

if (typeof Object.hasOwn !== "function") {
    Object.defineProperty(Object, "hasOwn", {
        configurable: true,
        writable: true,
        value: function hasOwn(object: object, property: PropertyKey): boolean {
            if (object === null || object === undefined) {
                throw new TypeError("Cannot convert undefined or null to object");
            }
            return Object.prototype.hasOwnProperty.call(Object(object), property);
        },
    });
}

if (typeof (Object as { groupBy?: unknown }).groupBy !== "function") {
    Object.defineProperty(Object, "groupBy", {
        configurable: true,
        writable: true,
        value: function groupBy<T, K extends PropertyKey>(items: Iterable<T>, callbackFn: (item: T, index: number) => K): Record<K, T[]> {
            const result = Object.create(null) as Record<K, T[]>;
            let index = 0;
            for (const item of items) {
                const key = callbackFn(item, index++);
                if (!Object.prototype.hasOwnProperty.call(result, key)) {
                    result[key] = [];
                }
                result[key].push(item);
            }
            return result;
        },
    });
}

if (typeof crypto !== "undefined" && typeof crypto.randomUUID !== "function" && typeof crypto.getRandomValues === "function") {
    Object.defineProperty(crypto, "randomUUID", {
        configurable: true,
        writable: true,
        value: function randomUUID(): `${string}-${string}-${string}-${string}-${string}` {
            const bytes = new Uint8Array(16);
            crypto.getRandomValues(bytes);
            bytes[6] = (bytes[6] & 0x0f) | 0x40;
            bytes[8] = (bytes[8] & 0x3f) | 0x80;
            const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"));
            return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10, 16).join("")}` as `${string}-${string}-${string}-${string}-${string}`;
        },
    });
}
