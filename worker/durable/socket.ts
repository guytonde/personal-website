/**
 * Close a WebSocket without throwing.
 *
 * The hibernation handlers echo the peer's close code back, which is the
 * documented way to complete the closing handshake. But some codes a peer can
 * *report* are forbidden to *send*: 1005 ("no status"), 1006 ("abnormal") and
 * 1015 ("TLS failure") are reserved for local use, and `close()` throws on
 * them. A reason longer than 123 UTF-8 bytes throws too. Without this, a
 * client that disconnects abruptly raises an exception inside the handler.
 */
export function safeClose(ws: WebSocket, code: number, reason = ''): void {
  const sendable = code === 1000 || (code >= 1001 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999);
  const outCode = sendable ? code : code === 1006 ? 1011 : 1000;

  let outReason = reason;
  while (new TextEncoder().encode(outReason).length > 123) outReason = outReason.slice(0, -1);

  try {
    ws.close(outCode, outReason);
  } catch {
    // Already closed, or closing. Nothing left to do.
  }
}

/** Send, ignoring a socket that has gone away since it was listed. */
export function safeSend(ws: WebSocket, message: string): boolean {
  try {
    ws.send(message);
    return true;
  } catch {
    return false;
  }
}
