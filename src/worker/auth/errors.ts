import { Schema } from 'effect';

export class AuthenticationFailed extends Schema.TaggedError<AuthenticationFailed>()(
    'AuthenticationFailed',
    {},
) {}

export class Unauthenticated extends Schema.TaggedError<Unauthenticated>()(
    'Unauthenticated',
    {},
) {}

export class Forbidden extends Schema.TaggedError<Forbidden>()(
    'Forbidden',
    {},
) {}

export class CsrfInvalid extends Schema.TaggedError<CsrfInvalid>()(
    'CsrfInvalid',
    {},
) {}

export class AccessLinkInvalid extends Schema.TaggedError<AccessLinkInvalid>()(
    'AccessLinkInvalid',
    {},
) {}

export class DevLoginUserNotFound extends Schema.TaggedError<DevLoginUserNotFound>()(
    'DevLoginUserNotFound',
    {},
) {}

export class AuthConflict extends Schema.TaggedError<AuthConflict>()(
    'AuthConflict',
    {},
) {}

export class WebAuthnOperationError extends Schema.TaggedError<WebAuthnOperationError>()(
    'WebAuthnOperationError',
    {
        operation: Schema.Literals([
            'authenticationOptions',
            'authenticationVerify',
            'registrationOptions',
            'registrationVerify',
        ]),
        cause: Schema.Defect(),
    },
) {}
