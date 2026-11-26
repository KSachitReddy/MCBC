// One interface over every brain provider.
//
//   const conv = createLLM(settings).conversation(system, tools, firstUserText)
//   const turn = await conv.next()        // { text, toolCalls: [{id, name, input}], refused }
//   conv.addResults([{ id, content, isError }], extraText)
//
// Claude goes through the official Anthropic SDK. Gemini, Hugging Face, Ollama,
// LM Studio and custom endpoints all speak the OpenAI-compatible chat API.
import Anthropic from '@anthropic-ai/sdk';
import { PROVIDERS } from './settings.js';
import { getRouter } from '../router/router.js';

export class LLMError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

// Claude models that accept server-side refusal fallbacks.
const FALLBACK_MODELS = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);

// ---------------------------------------------------------------------------
class ClaudeConversation {
  constructor(client, s, system, tools, firstText) {
    this.client = client;
    this.s = s;
    this.system = [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }];
    this.tools = tools.map((t, i) => (i === tools.length - 1 ? { ...t, cache_control: { type: 'ephemeral' } } : t));
    this.messages = [{ role: 'user', content: firstText }];
  }

  async next() {
    for (;;) {
      const model = this.s.models.claude;
      const params = {
        model,
        max_tokens: 16000,
        system: this.system,
        tools: this.tools,
        messages: this.messages,
      };
      if (this.s.effort && this.s.effort !== 'default') params.output_config = { effort: this.s.effort };
      if (FALLBACK_MODELS.has(model)) {
        params.betas = ['server-side-fallback-2026-07-01'];
        params.fallbacks = 'default';
      }
      let r;
      try {
        r = await this.client.beta.messages.create(params);
      } catch (err) {
        throw wrapAnthropicError(err);
      }
      if (r.stop_reason === 'refusal') return { refused: true, text: '', toolCalls: [] };
      this.messages.push({ role: 'assistant', content: r.content });
      if (r.stop_reason === 'pause_turn') continue;
      const text = r.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      const toolCalls = r.stop_reason === 'tool_use'
        ? r.content.filter((b) => b.type === 'tool_use').map((b) => ({ id: b.id, name: b.name, input: b.input || {} }))
        : [];
      return { text, toolCalls, refused: false };
    }
  }

  addResults(results, extraText) {
    const content = results.map((r) => ({ type: 'tool_result', tool_use_id: r.id, content: r.content, is_error: r.isError }));
    if (extraText) content.push({ type: 'text', text: extraText });
    this.messages.push({ role: 'user', content });
  }
}

function wrapAnthropicError(err) {
  if (err instanceof Anthropic.AuthenticationError) return new LLMError('Claude rejected the API key', 401);
  if (err instanceof Anthropic.PermissionDeniedError) return new LLMError(`Claude: permission denied - ${err.message}`, 403);
  if (err instanceof Anthropic.NotFoundError) return new LLMError(`Claude: model not found - ${err.message}`, 404);
  if (err instanceof Anthropic.RateLimitError) return new LLMError('Claude rate limit reached', 429);
  if (err instanceof Anthropic.BadRequestError) return new LLMError(`Claude bad request: ${err.message}`, 400);
  if (err instanceof Anthropic.APIError) return new LLMError(`Claude API error: ${err.message}`, err.status);
  return new LLMError(`Claude connection problem: ${err.message}`, 0);
}

// ---------------------------------------------------------------------------
// OpenAI-compatible providers are stricter about JSON schema (Gemini especially):
// drop empty parameter objects and turn free-form nested objects into JSON strings.
function cleanSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (schema.type === 'object') {
    const props = schema.properties || {};
    if (Object.keys(props).length === 0) {
      return { type: 'string', description: `${schema.description || 'Object'} (JSON-encoded object)` };
    }
    const out = { type: 'object', properties: {} };
    if (schema.description) out.description = schema.description;
    for (const [k, v] of Object.entries(props)) out.properties[k] = cleanSchema(v);
    if (schema.required?.length) out.required = schema.required;
    return out;
  }
  if (schema.type === 'array') return { ...schema, items: cleanSchema(schema.items) };
  return schema;
}

function toOpenAITool(def) {
  const fn = { name: def.name, description: def.description };
  if (Object.keys(def.input_schema?.properties || {}).length) fn.parameters = cleanSchema(def.input_schema);
  return { type: 'function', function: fn };
}

class OpenAIConversation {
  constructor(cfg, system, tools, firstText) {
    this.cfg = cfg;
    this.tools = tools.map(toOpenAITool);
    this.messages = [{ role: 'system', content: system }, { role: 'user', content: firstText }];
  }

  async next() {
    const msg = await openaiChat(this.cfg, { messages: this.messages, tools: this.tools, tool_choice: 'auto' });
    const calls = (msg.tool_calls || []).map((c, i) => {
      c.id ||= `call_${Date.now()}_${i}`;
      let input = {};
      try { input = c.function?.arguments ? JSON.parse(c.function.arguments) : {}; } catch { input = {}; }
      return { id: c.id, name: c.function?.name, input };
    });
    const stored = { ...msg, content: msg.content ?? '' };
    delete stored.reasoning_content;
    delete stored.reasoning;
    if (!stored.tool_calls?.length) delete stored.tool_calls;
    this.messages.push(stored);
    return { text: (msg.content || '').trim(), toolCalls: calls, refused: false };
  }

  addResults(results, extraText) {
    for (const r of results) this.messages.push({ role: 'tool', tool_call_id: r.id, content: r.isError ? `ERROR: ${r.content}` : r.content });
    if (extraText) this.messages.push({ role: 'user', content: extraText });
  }
}

async function openaiFetch(cfg, path, init = {}) {
  if (!cfg.baseUrl) throw new LLMError('No base URL set for this provider', 400);
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.key) headers.Authorization = `Bearer ${cfg.key}`;
  let res;
  try {
    res = await fetch(cfg.baseUrl.replace(/\/+$/, '') + path, { ...init, headers, signal: AbortSignal.timeout(180_000) });
  } catch (err) {
    throw new LLMError(`${cfg.label}: cannot reach ${cfg.baseUrl} (${err.cause?.code || err.message})${cfg.local ? ' - is the local server running?' : ''}`, 0);
  }
  const body = await res.text();
  if (!res.ok) {
    let detail = body.slice(0, 300);
    try { const j = JSON.parse(body); detail = j.error?.message || j.message || j[0]?.error?.message || detail; } catch {}
    throw new LLMError(`${cfg.label} error ${res.status}: ${detail}`, res.status);
  }
  try { return JSON.parse(body); } catch { throw new LLMError(`${cfg.label}: invalid JSON response`, 502); }
}

async function openaiChat(cfg, extra) {
  const json = await openaiFetch(cfg, '/chat/completions', {
    method: 'POST',
    body: JSON.stringify({ model: cfg.model, max_tokens: 4096, ...extra }),
  });
  const msg = json.choices?.[0]?.message;
  if (!msg) throw new LLMError(`${cfg.label}: empty response`, 502);
  return msg;
}

// ---------------------------------------------------------------------------
export function createLLM(s, providerId = s.provider) {
  const p = PROVIDERS[providerId];
  if (!p) throw new LLMError(`unknown provider ${providerId}`, 400);
  const key = s.keys[providerId] || '';
  const model = s.models[providerId];
  if (!model) throw new LLMError(`No model selected for ${p.label}`, 400);
  if (p.needsKey && !key && !(providerId === 'claude' && process.env.ANTHROPIC_API_KEY)) {
    throw new LLMError(`No API key saved for ${p.label}`, 401);
  }

  if (p.kind === 'mesh') {
    const router = getRouter();
    return {
      label: 'Mesh - auto-routed',
      conversation() { throw new LLMError('The mesh brain does not use tool conversations', 400); },
      async ping() {
        const r = await router.run('CHAT', { prompt: 'Reply with exactly: OK' });
        if (!r.ok) throw new LLMError('No mesh node or local fallback model answered. Is the registry running and a worker online?', 0);
        return `${r.text.trim()} (from ${r.model} on ${r.node}, ${r.latencyMs} ms)`;
      },
      async listModels() {
        return (await router.nodes()).flatMap((n) => (n.models || []).map((m) => `${m.name} @ ${n.node}`)).sort();
      },
    };
  }

  if (p.kind === 'anthropic') {
    const client = new Anthropic(key ? { apiKey: key } : {});
    return {
      label: `${p.label} - ${model}`,
      conversation: (system, tools, first) => new ClaudeConversation(client, s, system, tools, first),
      async ping() {
        try {
          const r = await client.messages.create({ model, max_tokens: 1000, messages: [{ role: 'user', content: 'Reply with exactly: OK' }] });
          return r.content.filter((b) => b.type === 'text').map((b) => b.text).join('').trim() || '(empty reply)';
        } catch (err) { throw wrapAnthropicError(err); }
      },
      async listModels() {
        const ids = [];
        try {
          for await (const m of client.models.list()) ids.push(m.id);
        } catch (err) { throw wrapAnthropicError(err); }
        return ids;
      },
    };
  }

  const cfg = { baseUrl: s.baseUrls[providerId] || p.baseUrl, key, model, label: p.label, local: p.local };
  return {
    label: `${p.label} - ${model}`,
    conversation: (system, tools, first) => new OpenAIConversation(cfg, system, tools, first),
    async ping() {
      const msg = await openaiChat(cfg, { messages: [{ role: 'user', content: 'Reply with exactly: OK' }] });
      return (msg.content || '').trim() || '(empty reply)';
    },
    async listModels() {
      const json = await openaiFetch(cfg, '/models');
      return (json.data || json.models || []).map((m) => (m.id || m.name || '').replace(/^models\//, '')).filter(Boolean).sort();
    },
  };
}
