/**
 * Rationale capture — the agent's own words, read as they stream.
 *
 * The context hook sees an assistant message only on the *next* model request, which is
 * after the tools of this turn have already run. A rationale taken from the context hook is
 * therefore one turn late, and useless for the call it describes. This module captures the
 * text as it streams, keyed by session and message, so the gate can name the message that
 * was speaking when a tool call arrived.
 *
 * It keeps text, not messages: an assistant message also carries tool parts and usage, and
 * none of that may reach a prompt budget or a log. The map is bounded by sessions and by
 * bytes per session, because a long turn streams a lot and the oldest text is the least
 * useful.
 *
 * This module lives in the adapter, not the core: the streaming event is a host surface, and
 * the core does not know which host it runs on.
 */

/** How many sessions' partial messages are kept. Sessions may never end. */
const MAX_SESSIONS = 64;

/** How many messages per session, newest kept. A turn has few; a loop may have many. */
const MAX_MESSAGES = 8;

/** How many bytes of one message are kept. The core trims to its own cap at review time. */
const MAX_MESSAGE_BYTES = 8192;

/**
 * @returns {{ ingest: (event: object) => boolean, latest: (sessionID: string) => { text: string, messageID: string } | null }}
 */
export function createRationaleCapture() {
  /** @type {Map<string, Array<{ messageID: string, text: string, complete: boolean }>>} */
  const sessions = new Map();
  return {
    ingest: (event) => ingest(sessions, event),
    latest: (sessionID) => latest(sessions, sessionID),
  };
}

/**
 * The ordered messages of one session, moved to the most-recently-used end, or a new list.
 *
 * The oldest session is dropped when the map is full: a rationale for a session nobody has
 * spoken in for an hour is worth less than the one in front of the operator.
 */
function bucket(sessions, sessionID) {
  const found = sessions.get(sessionID);
  if (found) {
    sessions.delete(sessionID);
    sessions.set(sessionID, found);
    return found;
  }
  const made = [];
  sessions.set(sessionID, made);
  while (sessions.size > MAX_SESSIONS) {
    const oldest = sessions.keys().next();
    if (oldest.done) break;
    sessions.delete(oldest.value);
  }
  return made;
}

/** The message record for one ID, creating it and dropping the oldest beyond the cap. */
function slot(list, messageID) {
  const found = list.find((one) => one.messageID === messageID);
  if (found) return found;
  const made = { messageID, text: "", complete: false };
  list.push(made);
  while (list.length > MAX_MESSAGES) list.shift();
  return made;
}

/**
 * Keep the tail of a text within the byte cap.
 *
 * The tail is where an agent tends to conclude — "I should also update the docs" arrives at
 * the end of a long preamble — so truncation drops the beginning, not the reason.
 */
function keepTail(text) {
  return text.length > MAX_MESSAGE_BYTES ? text.slice(text.length - MAX_MESSAGE_BYTES) : text;
}

/**
 * Take one host event, and say whether it carried assistant text.
 *
 * Two shapes reach here: `message.part.updated`, which carries a part's text so far, and
 * `message.updated`, which marks a message finished. Anything else is ignored, so the caller
 * can pass every event cheaply.
 */
function ingest(sessions, event) {
  if (!event || typeof event.type !== "string") return false;
  const properties = event.properties && typeof event.properties === "object" ? event.properties : {};
  const info = properties.info || event.info || {};
  const part = properties.part || event.part || {};
  const sessionID = event.sessionID || properties.sessionID || info.sessionID || part.sessionID;
  const messageID = info.id || properties.messageID || part.messageID;
  if (!sessionID || !messageID) return false;
  // Only an assistant message is a rationale. A user part is authority, and the paths that
  // already carry user input keep it.
  if (info.role && info.role !== "assistant") return false;

  if (event.type === "message.part.updated") {
    if (part.type !== "text" || typeof part.text !== "string") return false;
    // A part update repeats the whole part so far, so the newest text replaces the old
    // rather than being appended to it.
    const record = slot(bucket(sessions, sessionID), messageID);
    record.text = keepTail(part.text);
    return true;
  }
  if (event.type === "message.updated") {
    const done = bucket(sessions, sessionID).find((one) => one.messageID === messageID);
    if (done) done.complete = true;
    return true;
  }
  return false;
}

/** The newest message of a session that carries text, or null. */
function latest(sessions, sessionID) {
  const list = sessions.get(sessionID);
  if (!list) return null;
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const record = list[index];
    if (record.text.trim() !== "") return { text: record.text, messageID: record.messageID, complete: record.complete };
  }
  return null;
}
