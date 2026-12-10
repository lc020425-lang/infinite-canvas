import crypto from "node:crypto";
import { promisify } from "node:util";
import bcrypt from "bcryptjs";
import type { TokenPayload, UserRole } from "./types.ts";

const scryptAsync = promisify(crypto.scrypt);
const SCRYPT_KEYLEN = 64;
const TOKEN_TTL_SEC = 7 * 24 * 60 * 60;
const BCRYPT_HASH_RE = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

export async function hashPassword(password: string): Promise<string> {
    const salt = crypto.randomBytes(16).toString("hex");
    const derived = (await scryptAsync(password, salt, SCRYPT_KEYLEN)) as Buffer;
    return `scrypt:${salt}:${derived.toString("hex")}`;
}

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
    if (typeof password !== "string" || typeof storedHash !== "string" || !storedHash) {
        return false;
    }
    if (BCRYPT_HASH_RE.test(storedHash)) {
        try {
            const normalized = storedHash.startsWith("$2y$") ? `$2a$${storedHash.slice(4)}` : storedHash;
            return await bcrypt.compare(password, normalized);
        } catch {
            return false;
        }
    }
    const parts = storedHash.split(":");
    if (parts.length !== 3 || parts[0] !== "scrypt") return false;
    const [, salt, expectedHex] = parts;
    if (!salt || !expectedHex) return false;
    try {
        const expected = Buffer.from(expectedHex, "hex");
        if (expected.length !== SCRYPT_KEYLEN) return false;
        const derived = (await scryptAsync(password, salt, SCRYPT_KEYLEN)) as Buffer;
        return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
    } catch {
        return false;
    }
}

function toBase64Url(input: Buffer | string): string {
    const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
    return buf.toString("base64url");
}

function fromBase64Url(input: string): Buffer {
    return Buffer.from(input, "base64url");
}

export function signToken(
    claims: { sub: string; username: string; role: UserRole; tv?: number },
    secret: string,
    ttlSec = TOKEN_TTL_SEC,
): string {
    const now = Math.floor(Date.now() / 1000);
    const payload: TokenPayload = {
        sub: claims.sub,
        username: claims.username,
        role: claims.role,
        tv: claims.tv ?? 0,
        iat: now,
        exp: now + ttlSec,
    };
    const headerPart = toBase64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const payloadPart = toBase64Url(JSON.stringify(payload));
    const signingInput = `${headerPart}.${payloadPart}`;
    const signature = crypto.createHmac("sha256", secret).update(signingInput).digest();
    return `${signingInput}.${toBase64Url(signature)}`;
}

export function verifyToken(token: string, secret: string): TokenPayload | null {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [headerPart, payloadPart, sigPart] = parts;
    if (!headerPart || !payloadPart || !sigPart) return null;
    try {
        const expectedSig = crypto.createHmac("sha256", secret).update(`${headerPart}.${payloadPart}`).digest();
        const actualSig = fromBase64Url(sigPart);
        if (actualSig.length !== expectedSig.length || !crypto.timingSafeEqual(actualSig, expectedSig)) {
            return null;
        }
        const header = JSON.parse(fromBase64Url(headerPart).toString("utf8")) as { alg?: string };
        if (header.alg !== "HS256") return null;
        const payload = JSON.parse(fromBase64Url(payloadPart).toString("utf8")) as Partial<TokenPayload>;
        if (
            typeof payload.sub !== "string"
            || typeof payload.username !== "string"
            || (payload.role !== "admin" && payload.role !== "member")
            || (payload.tv !== undefined && typeof payload.tv !== "number")
            || typeof payload.iat !== "number"
            || typeof payload.exp !== "number"
        ) {
            return null;
        }
        if (Math.floor(Date.now() / 1000) >= payload.exp) return null;
        return payload as TokenPayload;
    } catch {
        return null;
    }
}

function deriveAesKey(rawKey: string): Buffer {
    if (/^[0-9a-f]{64}$/i.test(rawKey)) {
        return Buffer.from(rawKey, "hex");
    }
    return crypto.createHash("sha256").update(rawKey, "utf8").digest();
}

export function encryptApiKey(plaintext: string, rawKey: string): string {
    if (!plaintext) return "";
    const key = deriveAesKey(rawKey);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `gcm:${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptApiKey(ciphertext: string, rawKey: string): string {
    if (!ciphertext) return "";
    const parts = ciphertext.split(":");
    if (parts.length !== 4 || parts[0] !== "gcm") {
        throw new Error("Invalid encrypted API key format");
    }
    const [, ivHex, tagHex, dataHex] = parts;
    const key = deriveAesKey(rawKey);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivHex, "hex"));
    decipher.setAuthTag(Buffer.from(tagHex, "hex"));
    const decrypted = Buffer.concat([decipher.update(Buffer.from(dataHex, "hex")), decipher.final()]);
    return decrypted.toString("utf8");
}

export function maskApiKey(plaintext: string): string {
    const trimmed = plaintext.trim();
    if (!trimmed) return "";
    if (trimmed.length <= 4) return "****";
    if (trimmed.length <= 8) return `****${trimmed.slice(-2)}`;
    const prefix = trimmed.slice(0, 3);
    const suffix = trimmed.slice(-4);
    return `${prefix}****${suffix}`;
}

export function generateHexSecret(bytes = 32): string {
    return crypto.randomBytes(bytes).toString("hex");
}
