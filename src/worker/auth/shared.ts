/** Name validation and the ID, token, hash and clock shorthands. */
import { Clock } from 'effect';

import { generateRandomToken, generateSafeId, sha256Bytes } from './crypto';

export const validName = (value: string, maximum: number): boolean =>
    value.trim() === value && value.length > 0 && value.length <= maximum;

export const token = () => generateRandomToken();
export const safeId = () => generateSafeId();
export const hash = (value: string | Uint8Array) => sha256Bytes(value);
export const now = Clock.currentTimeMillis;
