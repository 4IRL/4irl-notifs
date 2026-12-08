import { ApiError } from './api/client';

/**
 * The message of delivery-api's 400 for a heartbeat check on an unknown app. The
 * server envelope has no machine code, so the web matches the text; a node test
 * under scripts/ pins this literal to the Go `errMsgUnknownApp`.
 */
export const HEARTBEAT_UNKNOWN_APP_MESSAGE = 'unknown app';

/** True only for the 400 whose message is exactly the unknown-app literal. */
export function isUnknownAppRejection(rejection: unknown): boolean {
  return (
    rejection instanceof ApiError &&
    rejection.status === 400 &&
    rejection.message === HEARTBEAT_UNKNOWN_APP_MESSAGE
  );
}
