import { customType } from 'drizzle-orm/sqlite-core';

/** A BLOB read as a Uint8Array: D1 returns BLOBs as ArrayBuffers or arrays. */
export const bytes = customType<{
    data: Uint8Array;
    driverData: ArrayBuffer | ArrayLike<number>;
}>({
    dataType: () => 'blob',
    fromDriver: (value) => new Uint8Array(value),
});
