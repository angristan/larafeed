import { Schema } from 'effect';

export class RefreshCommandResponse extends Schema.Class<RefreshCommandResponse>(
    'RefreshCommandResponse',
)({
    /** The ID of the refresh workflow instance. */
    operationId: Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1)),
}) {}
