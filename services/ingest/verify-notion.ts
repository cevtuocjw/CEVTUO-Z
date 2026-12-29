// Regression checks for `appendNotesToLearn` day-toggle handling.
// Run: bun run services/ingest/verify-notion.ts
//
// The Learn page's day toggles are Notion **date mentions** (`@December 29, 2026`
// in the UI). Matching by rendered title alone both missing the mention form
// (depending on locale) and creating a plain-text `2026-12-29` duplicate is the
// bug these cases pin down.
import { appendNotesToLearn } from './src/notion.ts';

type Call = { method: string; path: string; body: any };
let calls: Call[] = [];

function mockFetch(topChildren: any[]) {
  calls = [];
  (globalThis as any).fetch = async (url: string, init: any) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v1/, '') + u.search;
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    let json: any = {};
    if (method === 'GET' && path.startsWith('/blocks/page-id/children')) {
      json = { results: topChildren, has_more: false };
    } else if (method === 'PATCH') {
      json = { results: [{ id: 'new-block-id' }], id: 'new-block-id' };
    }
    return new Response(JSON.stringify(json), { status: 200 });
  };
}

const note: any = {
  text: '划线', note: '笔记', book: '书', chapter: '章', pageno: 12,
  datetime: '2026-12-29 08:00:00', at: 1766966400, authors: '', folder: 'news1',
};
const mentionDay = (id: string, start: string, rendered = 'December 29, 2026') => ({
  id, type: 'toggle', has_children: true,
  toggle: { rich_text: [{ type: 'mention', mention: { type: 'date', date: { start } }, plain_text: rendered }] },
});
const plainDay = (id: string, text: string) => ({
  id, type: 'toggle', has_children: true,
  toggle: { rich_text: [{ type: 'text', text: { content: text }, plain_text: text }] },
});
const now = new Date('2026-12-29T08:30:00+08:00');

// A) only a date-mention toggle exists (rendered title isn't YYYY-MM-DD): reuse it.
mockFetch([plainDay('plain-28', '2026-12-28'), mentionDay('mention-29', '2026-12-29')]);
let r = await appendNotesToLearn({ token: 't', pageId: 'page-id', notes: [note], since: 100, until: 200, now });
if (r.dayCreated || r.dayTitle !== '2026-12-29') throw new Error('A: should reuse mention day toggle');
if (!calls.some((c) => c.method === 'PATCH' && c.path.includes('/blocks/mention-29/children'))) throw new Error('A: did not append under mention toggle');
if (calls.some((c) => c.method === 'PATCH' && c.path === '/blocks/page-id/children')) throw new Error('A: wrongly created a day toggle');

// B) plain text + mention for the same day: prefer the user's mention toggle.
mockFetch([plainDay('plain-29', '2026-12-29'), mentionDay('mention-29', '2026-12-29')]);
await appendNotesToLearn({ token: 't', pageId: 'page-id', notes: [note], until: 200, now });
if (!calls.some((c) => c.method === 'PATCH' && c.path.includes('/blocks/mention-29/children'))) throw new Error('B: did not prefer mention toggle');

// C) no day toggle yet: create it as a date mention, not plain text.
mockFetch([plainDay('plain-28', '2026-12-28')]);
r = await appendNotesToLearn({ token: 't', pageId: 'page-id', notes: [note], until: 200, now });
const create = calls.find((c) => c.method === 'PATCH' && c.path === '/blocks/page-id/children');
const rt = create?.body?.children?.[0]?.toggle?.rich_text?.[0];
if (!r.dayCreated || rt?.type !== 'mention' || rt?.mention?.type !== 'date' || rt?.mention?.date?.start !== '2026-12-29') {
  throw new Error('C: created day toggle must be a date mention: ' + JSON.stringify(rt));
}

// D) legacy plain-text toggle (with stray whitespace) still matched.
mockFetch([plainDay('plain-29', ' 2026-12-29 ')]);
await appendNotesToLearn({ token: 't', pageId: 'page-id', notes: [note], until: 200, now });
if (!calls.some((c) => c.method === 'PATCH' && c.path.includes('/blocks/plain-29/children'))) throw new Error('D: did not match plain-text toggle');

// E) a mention for another date must not match.
mockFetch([mentionDay('mention-28', '2026-12-28', '2026-12-28')]);
r = await appendNotesToLearn({ token: 't', pageId: 'page-id', notes: [note], until: 200, now });
if (!r.dayCreated) throw new Error('E: matched wrong date');

console.log('verify-notion: A/B/C/D/E PASS');
