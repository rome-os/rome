// Limits on the files sent with a chat message, shared by the server, the
// dashboard and the iOS app (which keeps a copy).

/**
 * The most the files of one message may add up to, in bytes. A request
 * through Rome Cloud's proxy carries at most 100 MB, and the text and the
 * form need room too.
 */
export const MAX_MESSAGE_UPLOAD_BYTES = 90 * 1024 * 1024;
