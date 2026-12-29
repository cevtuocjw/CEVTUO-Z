/**
 * Notion writer for KOReader annotations.
 *
 * Target: the user's "Learn" page. Each calendar day has a top-level toggle
 * titled `YYYY-MM-DD`; inside it we append one nested toggle per notes sync:
 *
 *   <from YYYY-MM-DD HH:mm> 到 <to YYYY-MM-DD HH:mm> KOReader 笔记
 *     • highlighted text
 *       笔记：...
 *       《book》 · chapter · 第 N 页 · datetime   (gray italic)
 *
 * Notes are taken from KOReader's sidecar metadata (`.sdr/metadata.<ext>.lua`)
 * by the plugin; the plugin only sends them on the first sync of each day.
 */
import type { PaperrNote } from '@cevtuo/schema';

const NOTION_API = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';
const MAX_RT = 1900;
const MAX_CHILDREN = 90;

interface RichText {
  type: 'text';
  text: { content: string };
  annotations?: { bold?: boolean; italic?: boolean; color?: string };
}

async function notion(token: string, method: string, path: string, body?: unknown): Promise<any> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const res = await fetch(`${NOTION_API}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          'Notion-Version': NOTION_VERSION,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 429 || res.status >= 500) {
        const wait = Number(res.headers.get('retry-after') ?? '1');
        await new Promise((r) => setTimeout(r, Math.min(5, wait) * 1000));
        lastErr = new Error(`Notion HTTP ${res.status}`);
        continue;
      }
      const text = await res.text();
      if (!res.ok) throw new Error(`Notion ${res.status}: ${text.slice(0, 200)}`);
      return text ? JSON.parse(text) : {};
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

function chunksForRichText(text: string): RichText[] {
  const out: RichText[] = [];
  for (let i = 0; i < text.length; i += MAX_RT) {
    out.push({ type: 'text', text: { content: text.slice(i, i + MAX_RT) } });
  }
  return out.length ? out : [{ type: 'text', text: { content: '' } }];
}

function pad(n: number): string {
  return String(n).padStart(2, '0');
}
function dayKey(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
function fmtMin(epochSec: number): string {
  const d = new Date(epochSec * 1000);
  return `${dayKey(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function plainRichText(rich: any[] | undefined): string {
  return (rich ?? []).map((r) => r?.plain_text ?? r?.text?.content ?? '').join('');
}

/**
 * The Learn page's day toggles are Notion **date mentions**
 * (`@December 29, 2026` in the UI; API: `mention.date.start = "2026-12-29"`),
 * not plain text. A day toggle therefore has to be recognised by the date it
 * points at, never by its rendered title — the same day can look like
 * `2026-12-29`, `@2026-12-29` or `@December 29, 2026` depending on locale.
 */
function isDateMention(r: any, dayTitle: string): boolean {
  if (r?.type !== 'mention' || r?.mention?.type !== 'date') return false;
  const start = r?.mention?.date?.start;
  return typeof start === 'string' && start.slice(0, 10) === dayTitle;
}

function isDayToggle(b: any, dayTitle: string): boolean {
  if (b?.type !== 'toggle') return false;
  const rt: any[] = b?.toggle?.rich_text ?? [];
  if (rt.some((r) => isDateMention(r, dayTitle))) return true;
  return plainRichText(rt).trim() === dayTitle;
}

function mentionsDay(b: any, dayTitle: string): boolean {
  return (b?.toggle?.rich_text ?? []).some((r: any) => isDateMention(r, dayTitle));
}

function idOf(res: any): string {
  return res?.results?.[0]?.id ?? res?.id ?? '';
}

async function listChildren(token: string, blockId: string): Promise<any[]> {
  const all: any[] = [];
  let cursor: string | undefined;
  do {
    const qs = cursor ? `?page_size=100&start_cursor=${encodeURIComponent(cursor)}` : '?page_size=100';
    const r = await notion(token, 'GET', `/blocks/${blockId}/children${qs}`);
    all.push(...(r.results ?? []));
    cursor = r.has_more ? r.next_cursor : undefined;
  } while (cursor);
  return all;
}

function buildNoteBlocks(notes: PaperrNote[]): any[] {
  const blocks: any[] = [];
  for (const n of notes) {
    const text = (n.text || '').trim() || '（无划线文本）';
    const note = (n.note || '').trim();
    const meta = [
      `《${n.book || '未知书名'}》`,
      n.chapter ? n.chapter : null,
      n.pageno ? `第 ${n.pageno} 页` : null,
      n.datetime || null,
    ]
      .filter(Boolean)
      .join(' · ');
    const rt: RichText[] = [];
    for (const c of chunksForRichText(text)) rt.push({ ...c, annotations: { bold: true } });
    if (note) {
      for (const c of chunksForRichText(`\n笔记：${note}`)) rt.push(c);
    }
    for (const c of chunksForRichText(`\n${meta}`)) {
      rt.push({ ...c, annotations: { italic: true, color: 'gray' } });
    }
    blocks.push({
      object: 'block',
      type: 'bulleted_list_item',
      bulleted_list_item: { rich_text: rt },
    });
  }
  return blocks;
}

export interface NotesSyncInput {
  token: string;
  pageId: string;
  notes: PaperrNote[];
  since?: number;
  until?: number;
  now?: Date;
}

export interface NotesSyncResult {
  toggleId: string;
  toggleTitle: string;
  dayTitle: string;
  dayCreated: boolean;
  count: number;
}

export async function appendNotesToLearn(input: NotesSyncInput): Promise<NotesSyncResult> {
  const { token, pageId, notes } = input;
  const now = input.now ?? new Date();
  const until = input.until && input.until > 0 ? input.until : Math.floor(now.getTime() / 1000);
  const dayTitle = dayKey(now);

  // Find today's top-level day toggle. Match by date semantics: plain-text
  // `YYYY-MM-DD` (older script output / manual typing) AND Notion date mentions
  // like `@December 29, 2026`. When both forms exist for the same day, the date
  // mention is the user's own toggle — append there and leave the duplicate.
  const top = await listChildren(token, pageId);
  const dayToggles = top.filter((b) => isDayToggle(b, dayTitle));
  const preferred = dayToggles.filter((b) => mentionsDay(b, dayTitle));
  let dayId: string;
  let dayCreated = false;
  if (dayToggles.length > 0) {
    const chosen = preferred.length > 0 ? preferred : dayToggles;
    dayId = chosen[chosen.length - 1].id;
  } else {
    // Create the day toggle the same way the page already writes days: a date
    // mention (`@December 29, 2026`), not a plain-text `2026-12-29` string.
    const created = await notion(token, 'PATCH', `/blocks/${pageId}/children`, {
      children: [
        {
          object: 'block',
          type: 'toggle',
          toggle: {
            rich_text: [
              { type: 'mention', mention: { type: 'date', date: { start: dayTitle } } },
            ],
          },
        },
      ],
    });
    dayId = idOf(created);
    if (!dayId) throw new Error('Notion: created day toggle has no id');
    dayCreated = true;
  }

  const earliest = notes.reduce((m, n) => (n.at && (m === 0 || n.at < m) ? n.at : m), 0);
  const from = input.since && input.since > 0 ? input.since : earliest || until;
  const toggleTitle = `${fmtMin(from)} 到 ${fmtMin(until)} KOReader 笔记`;
  const blocks = buildNoteBlocks(notes);

  const createdToggle = await notion(token, 'PATCH', `/blocks/${dayId}/children`, {
    children: [
      {
        object: 'block',
        type: 'toggle',
        toggle: {
          rich_text: chunksForRichText(toggleTitle),
          children: blocks.slice(0, MAX_CHILDREN),
        },
      },
    ],
  });
  const toggleId: string = idOf(createdToggle);
  if (!toggleId) throw new Error('Notion: created notes toggle has no id');
  for (let i = MAX_CHILDREN; i < blocks.length; i += MAX_CHILDREN) {
    await notion(token, 'PATCH', `/blocks/${toggleId}/children`, {
      children: blocks.slice(i, i + MAX_CHILDREN),
    });
  }
  return { toggleId, toggleTitle, dayTitle, dayCreated, count: notes.length };
}
