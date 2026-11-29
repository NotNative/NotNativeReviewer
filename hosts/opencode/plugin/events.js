/**
 * Stream events — the agent's text as it streams, and every other session event.
 *
 * Assistant text is the agent's stated reason for the call it is about to make, and it is
 * only readable *before* that call if it is taken from the stream: the context hook sees the
 * message one model request too late. This module owns the subscription that does that, and
 * the rest of the dispatch behind it, so the hook registry in `hooks.js` stays a registry.
 *
 * `src/nnr/rationale.js` says what the text is worth: evidence for the reviewer, never
 * authority, never an anchor, never persisted.
 */
import { loadCore } from "./core.js";
const core = await loadCore();
const { STEP } = core.telemetry;
const { recordQuestionReply } = core.questions;

/**
 * The events the gate subscribes to. The two message events carry the agent's text as it
 * streams, which is the only moment it can be read before the call it explains.
 */
const EVENT_TYPES = Object.freeze([
  "session.created",
  "session.updated",
  "session.end",
  "session.deleted",
  "session.idle",
  "session.status",
  "question.replied",
  "question.v2.replied",
  "message.part.updated",
  "message.updated",
]);

/**
 * Register the event subscription, and say whether the host provided it.
 *
 * @returns {boolean} true when the host has an event surface and the gate is listening
 */
export function registerEvents(ctx, deps) {
  if (!ctx.event || typeof ctx.event.subscribe !== "function") return false;
  // A host that accepts only a handler is handled by the fallback, not by a call whose
  // second argument it would read as the handler.
  if (ctx.event.subscribe.length < 2) return false;
  try {
    ctx.event.subscribe({ types: EVENT_TYPES }, (event) => handleEvent(deps, event));
  } catch {
    return false;
  }
  return true;
}

/**
 * The same registration for a host whose `subscribe` takes only the handler.
 *
 * A three-argument form is rejected rather than ignored on some hosts, and a rejected
 * subscription is a gate that never hears the agent. The event list is an optimization; a
 * host that does not accept it still receives everything the gate needs.
 */
export function registerEventsTwoArgument(ctx, deps) {
  if (!ctx.event || typeof ctx.event.subscribe !== "function") return false;
  if (ctx.event.subscribe.length >= 2) return false;
  try {
    ctx.event.subscribe((event) => handleEvent(deps, event));
  } catch {
    return false;
  }
  return true;
}

/** Write the state file after a change (§5.6). A failed write never decides a call. */
function saveState(deps) {
  try {
    if (deps.state && typeof deps.state.save === "function") deps.state.save(deps.stores);
  } catch {
    // The in-memory stores still answer.
  }
}

/** One session event: any failure is a gap in the record, never a broken stream. */
function handleEvent(deps, event) {
  try {
    dispatchEvent(deps, event);
  } catch {
    // An unreadable event is a gap in the record, never a broken stream.
  }
}

/** The body of the subscription: streamed text, questions, parent links, lifecycle. */
function dispatchEvent(deps, event) {
  if (ingestStreamEvent(deps, event)) return;
  // A question answer is user authority, not a lifecycle event. Append it and stop.
  if (event && typeof event.type === "string" && event.type.startsWith("question.")) {
    recordQuestionReply(deps, event);
    saveState(deps);
    return;
  }
  // A created or updated session names its parent. That link is the only evidence
  // that this session is a delegate rather than a session the user opened.
  const info = event && event.properties && event.properties.info;
  if (info && typeof info.id === "string" && typeof info.parentID === "string" && info.parentID !== "") {
    linkParentFromEvent(deps, info);
    return;
  }
  const sessionID = event && (event.sessionID || (event.properties && event.properties.sessionID));
  if (!sessionID) return;
  deps.telemetry.record(STEP.EVENT_OBSERVED, { sessionID, data: { eventType: event.type } });
}

/**
 * Take an assistant-text event into the rationale capture, and say whether it was one.
 *
 * A malformed event must not break the stream, and a failed capture must not decide
 * anything: the reviewer simply gets no rationale, which `projection.built` records.
 */
function ingestStreamEvent(deps, event) {
  if (!deps.rationale || !event || typeof event.type !== "string") return false;
  if (event.type !== "message.part.updated" && event.type !== "message.updated") return false;
  try {
    deps.rationale.ingest(event);
  } catch {
    // The package and the trail still hold what they always held.
  }
  return true;
}

/** Record a delegated session's parent, and save the state when it is new. */
function linkParentFromEvent(deps, info) {
  const linked = deps.stores.packages.linkParent(info.id, info.parentID);
  if (!linked.linked) return;
  deps.telemetry.record(STEP.DELEGATION_OBSERVED, {
    sessionID: info.id,
    data: { inherited: linked.inherited, via: "event" },
  });
  saveState(deps);
}
