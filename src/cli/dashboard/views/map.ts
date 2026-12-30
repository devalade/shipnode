import { text, truncate, widthOf, type Frame, type Rect } from '../../../vendor/tui.js';
import { drawEnds, drawSpans, span, spansWidth, type Span, type Spans } from '../../monitor/draw.js';
import type { Tone } from '../../monitor/theme.js';
import type { Controls } from '../controls.js';
import { big, BIG_ROWS, bigWidth, card, CARD_EDGES, CARD_INSET, gauge, ink, look, mix } from '../look.js';
import { connectedTo, type AppServer, type Database, type Entry, type Link, type Topology } from '../topology.js';
import { toneColor, toneDot } from './chrome.js';

export interface MapView {
  topology: Topology;
  scroll: number;
  open: (node: Entry | AppServer | Database) => void;
}

/** One row of a card. A function draws itself, for gauges. */
type Line = { left: Spans; right?: Spans } | ((frame: Frame, rect: Rect) => void);

interface Box {
  id: string;
  lines: Line[];
  rect: Rect;
  open: () => void;
}

const CARD_COLUMNS = 42;
const SMALLEST_CARD = 20;

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** Draws how everything is connected, left to right. Returns how far it can scroll. */
export function drawMap(frame: Frame, rect: Rect, controls: Controls, view: MapView): number {
  const { topology } = view;
  const columns = [
    { title: 'Traffic', nodes: topology.entries, linesOf: entryLines },
    { title: 'App servers', nodes: topology.servers, linesOf: serverLines },
    { title: 'Databases', nodes: topology.databases, linesOf: databaseLines },
  ].filter((column) => column.nodes.length > 0) as Array<{ title: string; nodes: Array<Entry | AppServer | Database>; linesOf: (node: never, width: number, names: number) => Line[] }>;
  if (columns.length === 0) {
    return 0;
  }
  // A bundle of lines needs a lane of its own, or two databases look like one.
  const hubs = Math.max(topology.entries.length, new Set(topology.links.flatMap(({ to }) => (to.startsWith('database:') ? [to] : []))).size);
  const widestGap = columns.length === 1 ? 0 : Math.floor((rect.columns - SMALLEST_CARD * columns.length) / (columns.length - 1));
  const crowded = hubs + 3 > widestGap;
  const smallestGap = Math.max(rect.columns >= 96 ? 9 : 5, crowded ? 0 : hubs + 3);
  const width = Math.min(CARD_COLUMNS, Math.floor((rect.columns - smallestGap * (columns.length - 1)) / columns.length));
  const gap = columns.length === 1 ? 0 : Math.min(Math.max(16, smallestGap), Math.floor((rect.columns - width * columns.length) / (columns.length - 1)));

  // With all three columns the counts stand on top of them and are their titles.
  const tall = rect.rows >= 26;
  const titled = crowded || !(tall && columns.length === 3);
  const used = drawSummary(frame, rect, topology, tall, titled ? Math.floor(rect.columns / 3) : width + gap) + (titled ? 1 : 0);
  const area: Rect = { ...rect, y: rect.y + used, rows: Math.max(0, rect.rows - used) };

  /** `names` is how many lines of apps or addresses a card may take; one means the short form. */
  const stack = (names: number): Array<{ lines: Line[]; node: Entry | AppServer | Database }[]> =>
    columns.map(({ nodes, linesOf }) => nodes.map((node) => ({ node, lines: linesOf(node as never, width - CARD_INSET, names) })));
  const heightOf = (cards: ReadonlyArray<{ lines: Line[] }>): number => cards.reduce((sum, { lines }) => sum + lines.length + CARD_EDGES + 1, -1);
  const stacks = [10, 4].map(stack).find((candidate) => Math.max(...candidate.map(heightOf)) <= area.rows) ?? stack(1);
  const height = Math.max(...stacks.map(heightOf));
  const overflow = Math.max(0, height - area.rows);
  const scroll = Math.min(view.scroll, overflow);

  const boxes = new Map<string, Box>();
  stacks.forEach((cards, column) => {
    const x = rect.x + column * (width + gap);
    if (titled && !crowded) {
      text(frame, x + 2, area.y - 1, columns[column].title, ink(look.faint));
    }
    let y = area.y - scroll + Math.floor((height - heightOf(cards)) / 2);
    for (const { node, lines } of cards) {
      const box: Rect = { x, y, columns: width, rows: lines.length + CARD_EDGES };
      boxes.set(node.id, { id: node.id, lines, rect: box, open: () => view.open(node) });
      y += box.rows + 1;
    }
  });

  const inView = (box: Box): boolean => box.rect.y >= area.y && box.rect.y + box.rect.rows <= area.y + area.rows;
  const visible = [...boxes.values()].filter(inView);
  for (const box of visible) {
    controls.add(`map:${box.id}`, box.rect, box.open);
  }
  const active = controls.activeId?.startsWith('map:') === true ? controls.activeId.slice(4) : null;
  const lit = active === null || !boxes.has(active) ? null : connectedTo(active, topology.links);

  // Too many bundles to tell apart: only those of the card pointed at.
  const links = crowded ? topology.links.filter(({ from, to }) => from === active || to === active) : topology.links;
  drawLinks(frame, area, links, boxes, lit);
  if (crowded) {
    drawSpans(frame, rect.x, area.y - 1, rect.columns, [span('Point at a card to see its connections', ink(look.faint))]);
  }
  for (const box of visible) {
    const near = lit === null || lit.has(box.id);
    const body = card(frame, box.rect, box.id === active ? look.raised : near ? look.card : mix(look.bg, look.card, 0.5));
    box.lines.forEach((line, index) => {
      const row: Rect = { ...body, y: body.y + index, rows: 1 };
      if (typeof line === 'function') {
        line(frame, row);
      } else {
        drawEnds(frame, row, line.left, line.right ?? []);
      }
    });
  }
  const below = [...boxes.values()].filter((box) => box.rect.y + box.rect.rows > area.y + area.rows).length;
  if (below > 0) {
    drawSpans(frame, rect.x, area.y + area.rows, rect.columns, [span(`↓ ${below} more`, ink(look.faint))]);
  }
  return overflow;
}

// ── The counts ───────────────────────────────────────────────────

function drawSummary(frame: Frame, rect: Rect, { entries, servers, databases }: Topology, tall: boolean, each: number): number {
  const balancers = entries.filter((entry) => entry.kind === 'balancer');
  const down = servers.filter((server) => server.tone === 'bad').length;
  const replicas = databases.reduce((sum, database) => sum + database.copies.length - 1, 0);
  const sick = databases.filter((database) => database.tone === 'bad' || database.tone === 'warn').length;
  const homes = new Map<string, number>();
  for (const app of servers.flatMap((server) => server.apps)) {
    homes.set(app.name, (homes.get(app.name) ?? 0) + 1);
  }
  const most = Math.max(0, ...homes.values());
  const stopped = balancers.filter((balancer) => balancer.tone === 'bad').length;
  const counts: Array<{ count: number; word: string; note: Span }> = [
    { count: balancers.length, word: 'load balancer', note: stopped > 0 ? span(`${stopped} down`, ink(look.bad, { bold: true })) : balancers.length > 0 ? span('in front', ink(look.soft)) : span('none in the config', ink(look.soft)) },
    { count: servers.length, word: 'app server', note: down > 0 ? span(`${down} not answering`, ink(look.bad, { bold: true })) : span(servers.length === 1 ? 'runs every app' : most > 1 ? `up to ${most} per app` : 'one per app', ink(look.soft)) },
    { count: databases.length, word: 'database', note: sick > 0 ? span(`${sick} need${sick === 1 ? 's' : ''} you`, ink(look.bad, { bold: true })) : span(databases.length === 0 ? 'none in the config' : replicas === 0 ? 'no replica' : `+ ${plural(replicas, 'replica')}`, ink(look.soft)) },
  ];
  if (!tall) {
    drawSpans(frame, rect.x, rect.y, rect.columns, counts.flatMap(({ count, word, note }, index) => [
      span(`${index === 0 ? '' : '   '}${plural(count, word)}`, { bold: true }),
      ...(word === 'database' || note.style?.bold === true ? [span(' '), note] : []),
    ]));
    return 2;
  }
  counts.forEach(({ count, word, note }, index) => {
    const x = rect.x + index * each;
    const after = x + (bigWidth(String(count)) ?? 0) + 2;
    big(frame, x, rect.y, String(count), count === 0 ? look.faint : look.text);
    drawSpans(frame, after, rect.y + BIG_ROWS - 2, each - (after - x) - 1, [span(`${word}${count === 1 ? '' : 's'}`, { bold: true })]);
    drawSpans(frame, after, rect.y + BIG_ROWS - 1, each - (after - x) - 1, [note]);
  });
  return BIG_ROWS + 2;
}

// ── What a card says ─────────────────────────────────────────────

/** A name keeps its room: a state that does not fit beside it goes under it, or is left out when all is well. */
function beside(left: Spans, state: string, tone: Tone, width: number): Line[] {
  const right = [span(state, ink(tone === 'ok' ? look.faint : toneColor(tone)))];
  if (state === '' || spansWidth(left) + widthOf(state) + 2 <= width) {
    return [{ left, right }];
  }
  return tone === 'ok' ? [{ left }] : [{ left }, { left: [span('    '), ...right] }];
}

/** Names over at most `rows` lines, with how many did not fit. */
function wrapNames(names: ReadonlyArray<{ text: string; style: Span['style'] }>, width: number, rows: number): Line[] {
  const lines: Span[][] = [[]];
  let at = 0;
  for (const [index, name] of names.entries()) {
    const last = lines.length === rows;
    const left = names.length - index;
    const need = widthOf(name.text) + (at === 0 ? 0 : 2);
    // The last line keeps room to say how many are missing.
    const reserve = last && left > 1 ? widthOf(`  +${left - 1}`) : 0;
    if (at > 0 && at + need + reserve > width) {
      if (last) {
        lines[rows - 1].push(span(`  +${left}`, ink(look.faint)));
        break;
      }
      lines.push([]);
      at = 0;
    }
    const room = width - at - (at === 0 ? 0 : 2) - (lines.length === rows && left > 1 ? widthOf(`  +${left - 1}`) : 0);
    lines[lines.length - 1].push(span(`${at === 0 ? '' : '  '}${truncate(name.text, room)}`, name.style));
    at += widthOf(name.text) + (at === 0 ? 0 : 2);
  }
  return lines.map((left) => ({ left }));
}

function entryLines(entry: Entry, width: number, names: number): Line[] {
  const title = { balancer: 'Load balancer', outside: 'Your own balancer', visitors: 'Visitors' }[entry.kind];
  const domains = entry.domains.map((domain) => ({ text: domain, style: ink(look.blue) }));
  const under = entry.kind === 'balancer' ? `on ${entry.server}` : entry.kind === 'outside' ? 'not run by ShipNode' : '';
  return [
    ...(entry.kind === 'balancer'
      ? beside([span(`${toneDot(entry.tone)} `, ink(toneColor(entry.tone))), span(title, { bold: true })], entry.tone === 'ok' ? '' : entry.state, entry.tone, width)
      : [{ left: [span(title, { bold: true })] }]),
    ...(under === '' ? [] : [{ left: [span(under, ink(look.soft))] }]),
    ...(domains.length === 0 ? [] : wrapNames(domains, width, names)),
  ];
}

function serverLines(server: AppServer, width: number, rows: number): Line[] {
  const names = server.apps.map((app) => ({
    text: app.copies > 1 ? `${app.name} ×${app.copies}` : app.name,
    style: ink(app.tone === 'bad' || app.tone === 'warn' ? toneColor(app.tone) : look.soft),
  }));
  const { cpu, memory } = server;
  return [
    ...beside(
      [span(`${toneDot(server.tone)} `, ink(toneColor(server.tone))), span(server.name, { bold: true })],
      server.tone === 'bad' ? 'unreachable' : server.apps.length > 1 ? plural(server.apps.length, 'app') : '',
      server.tone, width,
    ),
    ...(rows > 1 && cpu !== null && memory !== null ? [(frame: Frame, row: Rect): void => {
      const half = Math.floor(row.columns / 2);
      ([['cpu', cpu], ['mem', memory]] as const).forEach(([label, share], index) => {
        text(frame, row.x + index * half, row.y, label, ink(look.faint));
        gauge(frame, row.x + index * half + 4, row.y, half - 6, share);
      });
    }] : []),
    ...wrapNames(names, width, rows),
  ];
}

function databaseLines(database: Database, width: number, rows: number): Line[] {
  const [first] = database.copies;
  const { pooler } = database;
  const poolerDown = pooler !== null && (pooler.tone === 'bad' || pooler.tone === 'warn');
  const notes = [...(database.synchronous ? ['synchronous'] : []), ...(pooler !== null && !poolerDown ? ['PgBouncer'] : [])].join(', ');
  const note: Line[] = [
    ...(poolerDown ? [{ left: [span(`${toneDot(pooler.tone)} PgBouncer ${pooler.state}`, ink(toneColor(pooler.tone)))] }] : []),
    ...(rows > 1 && notes !== '' ? [{ left: [span(notes, ink(look.faint))] }] : []),
  ];
  if (database.copies.length === 1) {
    return [
      ...beside([span(`${toneDot(first.tone)} `, ink(toneColor(first.tone))), span(database.name, { bold: true })], first.state, first.tone, width),
      { left: [span(`on ${first.server}`, ink(look.soft))] },
      ...note,
    ];
  }
  return [
    ...beside([span(database.name, { bold: true })], `${database.copies.length} copies`, 'ok', width),
    ...database.copies.flatMap((copy, index) => beside(
      [
        span(index === 0 ? '' : index === database.copies.length - 1 ? '└ ' : '├ ', ink(look.faint)),
        span(`${toneDot(copy.tone)} `, ink(toneColor(copy.tone))),
        span(copy.role === 'unknown' ? 'copy' : copy.role, ink(copy.role === 'primary' ? look.text : look.soft, { bold: copy.role === 'primary' })),
        span(`  ${copy.server}`, ink(look.soft)),
      ],
      copy.state, copy.tone, width,
    )),
    ...note,
  ];
}

// ── The lines between ────────────────────────────────────────────

const NORTH = 1;
const EAST = 2;
const SOUTH = 4;
const WEST = 8;
const SHAPES: Readonly<Record<number, string>> = {
  [NORTH | SOUTH]: '│', [EAST | WEST]: '─', [EAST | SOUTH]: '╭', [SOUTH | WEST]: '╮', [NORTH | EAST]: '╰', [NORTH | WEST]: '╯',
  [NORTH | EAST | SOUTH]: '├', [NORTH | SOUTH | WEST]: '┤', [EAST | SOUTH | WEST]: '┬', [NORTH | EAST | WEST]: '┴', [NORTH | EAST | SOUTH | WEST]: '┼',
};

interface Wire {
  /** Sides joined here, per bundle of lines. */
  sides: Map<string, number>;
  rank: number;
  color: string;
}

/**
 * Lines that share their hub (the balancer, the database) run in one lane, so a
 * bundle reads as one thing. Lines of other hubs pass under it without a joint.
 */
function drawLinks(frame: Frame, area: Rect, links: readonly Link[], boxes: ReadonlyMap<string, Box>, reach: ReadonlySet<string> | null): void {
  const wires = new Map<string, Wire>();
  const hubOf = (link: Link): string => (link.to.startsWith('database:') ? link.to : link.from);
  const lanes = new Map<number, string[]>();
  for (const link of links) {
    const from = boxes.get(link.from);
    const to = boxes.get(link.to);
    if (from === undefined || to === undefined) {
      continue;
    }
    const left = from.rect.x + from.rect.columns;
    const hubs = lanes.get(left) ?? [];
    lanes.set(left, hubs);
    const hub = hubOf(link);
    if (!hubs.includes(hub)) {
      hubs.push(hub);
    }
  }
  const middle = ({ rect }: Box): number => rect.y + Math.floor(rect.rows / 2);
  /** Where lines leave a card: not on the row of an arrow it has no part in, or they would look joined. */
  const leaving = (from: Box): number => {
    const own = new Set(links.flatMap((link) => (link.from === from.id ? [link.to] : [])));
    const right = [...boxes.values()].filter((box) => box.rect.x > from.rect.x);
    const next = Math.min(...right.map((box) => box.rect.x));
    const others = new Set(right.flatMap((box) => (box.rect.x === next && !own.has(box.id) ? [middle(box)] : [])));
    const center = middle(from);
    return [center, center - 1, center + 1].find((y) => y > from.rect.y && y < from.rect.y + from.rect.rows - 1 && !others.has(y)) ?? center;
  };
  for (const link of links) {
    const from = boxes.get(link.from);
    const to = boxes.get(link.to);
    if (from === undefined || to === undefined) {
      continue;
    }
    const left = from.rect.x + from.rect.columns;
    const right = to.rect.x - 1;
    const hubs = lanes.get(left) ?? [];
    const hub = hubOf(link);
    const room = Math.max(1, right - left - 2);
    const lane = left + 1 + (hubs.length === 1 ? Math.floor(room / 2) : Math.floor((hubs.indexOf(hub) * room) / hubs.length));
    const start = leaving(from);
    const end = middle(to);
    const lit = reach !== null && reach.has(link.from) && reach.has(link.to);
    const bad = link.tone === 'bad';
    const rank = lit ? 3 : bad ? 2 : 1;
    const color = bad ? look.bad : lit ? look.accent : mix(look.bg, look.soft, reach === null ? 0.6 : 0.25);
    const mark = (x: number, y: number, sides: number): void => {
      const key = `${x},${y}`;
      const wire = wires.get(key) ?? { sides: new Map<string, number>(), rank: 0, color };
      wire.sides.set(hub, (wire.sides.get(hub) ?? 0) | sides);
      if (rank > wire.rank) {
        wire.rank = rank;
        wire.color = color;
      }
      wires.set(key, wire);
    };
    for (let x = left; x < lane; x += 1) {
      mark(x, start, EAST | WEST);
    }
    if (start === end) {
      mark(lane, start, EAST | WEST);
    } else {
      const down = end > start;
      mark(lane, start, WEST | (down ? SOUTH : NORTH));
      for (let y = Math.min(start, end) + 1; y < Math.max(start, end); y += 1) {
        mark(lane, y, NORTH | SOUTH);
      }
      mark(lane, end, EAST | (down ? NORTH : SOUTH));
    }
    for (let x = lane + 1; x <= right; x += 1) {
      mark(x, end, EAST | WEST);
    }
  }
  const arrows = new Set(links.flatMap((link) => {
    const to = boxes.get(link.to);
    return to === undefined || !boxes.has(link.from) ? [] : [`${to.rect.x - 1},${middle(to)}`];
  }));
  for (const [key, wire] of wires) {
    const [x, y] = key.split(',').map(Number);
    if (y < area.y || y >= area.y + area.rows) {
      continue;
    }
    const sides = [...wire.sides.values()];
    const passes = sides.includes(NORTH | SOUTH) && sides.every((side) => side === (NORTH | SOUTH) || side === (EAST | WEST));
    const joined = passes ? NORTH | SOUTH : sides.reduce((sum, side) => sum | side, 0);
    text(frame, x, y, arrows.has(key) ? '▸' : SHAPES[joined] ?? '─', ink(wire.color));
  }
}
