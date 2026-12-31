const cacheBust = new URL(import.meta.url).search;
export const { execute } = await import(`./execute.js${cacheBust}`);
export const { testEnvironment, resolveAgyCommand } = await import(`./test.js${cacheBust}`);
export const { getConfigSchema } = await import(`./config-schema.js${cacheBust}`);

function readNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export const sessionCodec = {
  deserialize(raw) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const sessionId =
      readNonEmptyString(raw.sessionId) ??
      readNonEmptyString(raw.conversationId) ??
      readNonEmptyString(raw.conversation_id) ??
      readNonEmptyString(raw.session_id);
    return sessionId ? { sessionId } : null;
  },
  serialize(params) {
    if (!params) return null;
    const sessionId =
      readNonEmptyString(params.sessionId) ??
      readNonEmptyString(params.conversationId) ??
      readNonEmptyString(params.session_id);
    return sessionId ? { sessionId } : null;
  },
  getDisplayId(params) {
    if (!params) return null;
    const sid =
      readNonEmptyString(params.sessionId) ??
      readNonEmptyString(params.conversationId) ??
      readNonEmptyString(params.session_id);
    return sid ? sid.slice(0, 16) : null;
  },
};
