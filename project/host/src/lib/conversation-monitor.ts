export interface ConversationSlot {
  id?: string | number;
  session_id?: string | null;
  conversation_id?: string | null;
  is_processing?: boolean;
  state?: string;
  ctx_used?: number;
  generated?: number;
  prefill_done?: number;
  prompt_tokens?: number;
  tok_s?: number;
}
export interface MonitoredChat {
  id: string;
  title: string;
  messages: { streaming?: boolean }[];
  archived?: boolean;
  showcase?: boolean;
}
export interface ConversationReading extends ConversationSlot {
  key: string;
  title: string;
  current: boolean;
}

/** Cache occupancy and request capacity are not conversation identities. */
export function conversationReadings(chats: MonitoredChat[], current: MonitoredChat | null, slots: ConversationSlot[]): ConversationReading[] {
  const known = new Map(chats.filter(c => !c.archived && !c.showcase).map(c => [c.id, c]));
  if (current && !current.showcase && !current.archived) known.set(current.id, current);
  const result = new Map<string, ConversationReading>();
  const add = (chat: MonitoredChat) => {
    if (!result.has(chat.id)) result.set(chat.id, {
      key: chat.id, title: chat.title, current: chat.id === current?.id,
      is_processing: chat.messages.some(m => m.streaming),
      state: chat.messages.some(m => m.streaming) ? 'waiting' : 'idle',
    });
  };
  // Store order is stable across selection and telemetry updates.
  for (const chat of known.values()) if (chat.id === current?.id || chat.messages.some(m => m.streaming)) add(chat);
  const anonymous: ConversationSlot[] = [];
  for (const slot of slots) {
    const identity = slot.session_id || slot.conversation_id;
    if (!identity) { if (slot.is_processing) anonymous.push(slot); continue; }
    const chat = known.get(identity);
    // Ignore warmups, title helpers, external requests and deleted chats.
    if (!chat) continue;
    add(chat);
    const row = result.get(identity)!;
    // A session may own several slots. Prefer its active request to old cache.
    if (row.id == null || slot.is_processing || !row.is_processing) {
      const busy = row.is_processing || slot.is_processing;
      Object.assign(row, slot, { is_processing: busy });
    }
  }
  // Old backends cannot identify slots. Associate only an unambiguous request;
  // never guess which of several chats owns the engine's aggregate progress.
  const working = [...result.values()].filter(r => r.is_processing);
  if (working.length === 1 && anonymous.length === 1 && working[0].id == null)
    Object.assign(working[0], anonymous[0]);
  return [...result.values()].sort((a, b) => [...known.keys()].indexOf(a.key) - [...known.keys()].indexOf(b.key));
}

export function conversationProgress(row: ConversationSlot): number | null {
  if (!row.is_processing || !['reading', 'prefill', 'prompt'].includes(row.state ?? '')) return null;
  const { prefill_done: done, prompt_tokens: total } = row;
  return typeof done === 'number' && Number.isFinite(done) && typeof total === 'number' && Number.isFinite(total) && total > 0
    ? Math.round(Math.min(1, Math.max(0, done / total)) * 100) : null;
}
