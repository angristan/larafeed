import { customType } from 'drizzle-orm/sqlite-core';

export const bytes = customType<{ data: Uint8Array; driverData: Uint8Array }>({
    dataType: () => 'blob',
});
