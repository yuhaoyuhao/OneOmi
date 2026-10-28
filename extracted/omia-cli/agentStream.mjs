// Parse only public assistant text and coarse activity. Never expose reasoning/tool arguments.
export function createAgentStream(onActivity = () => {}) {
  let buffer = '', answer = '', session = null;
  function event(e) {
    if (e.type === 'system' && e.subtype === 'init') { session = e.session_id; onActivity('thinking'); }
    if (e.type === 'thread.started') { session = e.thread_id; onActivity('thinking'); }
    const item = e.item;
    if (e.type === 'item.started') onActivity(item?.type === 'agent_message' ? 'responding' : 'tool');
    if (e.type === 'item.completed' && item?.type === 'agent_message') { answer = item.text || ''; onActivity('responding'); }
    if (e.type === 'user' && e.message?.content?.some(b => b.type === 'tool_result')) onActivity('thinking');
    if (e.type === 'item.completed' && item?.type !== 'agent_message') onActivity('thinking');
    if (e.type === 'assistant') {
      const content = e.message?.content || [];
      if (content.some(b => b.type === 'tool_use')) onActivity('tool');
      const text = content.filter(b => b.type === 'text').map(b => b.text).join('\n');
      if (text) { answer = text; onActivity('responding'); }
    }
    if (e.type === 'stream_event') {
      const s = e.event;
      if (s?.type === 'content_block_start') onActivity(s.content_block?.type === 'tool_use' ? 'tool' : s.content_block?.type === 'thinking' ? 'thinking' : 'responding');
      if (s?.delta?.type === 'text_delta') onActivity('responding');
    }
    if (e.type === 'result' && !e.is_error && typeof e.result === 'string') answer = e.result;
  }
  return {
    push(chunk) { buffer += String(chunk); if (buffer.length > 2000000) buffer = buffer.slice(-2000000); const lines = buffer.split('\n'); buffer = lines.pop(); for (const line of lines) { try { event(JSON.parse(line)); } catch { /* custom/plain logs are not public answers */ } } },
    finish() { if (buffer.trim()) { try { event(JSON.parse(buffer)); } catch {} } return { answer, session: typeof session === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(session) ? session : null }; },
  };
}
