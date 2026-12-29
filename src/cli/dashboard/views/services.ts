import { text, type Frame, type Rect } from '../../../vendor/tui.js';
import { drawEnds, drawSpans, span } from '../../monitor/draw.js';
import { glyph } from '../../monitor/theme.js';
import { drawButtons, drawButtonsRight, TALL_ROWS, type Button, type Controls } from '../controls.js';
import { card, ink, look, mix } from '../look.js';
import type { Service } from '../services.js';
import { toneColor, toneDot } from './chrome.js';
import { drawMore } from './projects.js';

export const SERVICE_ROWS = 6;
export const SERVICES_HEAD = 4;

export interface ServicesView {
  services: readonly Service[];
  scroll: number;
  buttonsOf: (service: Service) => readonly Button[];
  /** For the whole workspace: backups. */
  buttons: readonly Button[];
}

/** The database of ShipNode's drawings: a stack of discs. */
function drawDiscs(frame: Frame, x: number, y: number, alive: boolean): void {
  const color = alive ? look.blue : look.faint;
  for (let row = 0; row < 3; row += 1) {
    text(frame, x, y + row, '▄████▄', ink(mix(color, look.card, row * 0.22)));
  }
}

export function drawServices(frame: Frame, rect: Rect, controls: Controls, view: ServicesView): void {
  drawButtonsRight(frame, controls, { ...rect, rows: TALL_ROWS }, view.buttons);
  drawSpans(frame, rect.x, rect.y, Math.floor(rect.columns / 2), [span('Databases', { bold: true })]);
  drawSpans(frame, rect.x, rect.y + 1, Math.floor(rect.columns * 0.6), [span('and other containers next to your apps', ink(look.soft))]);
  if (view.services.length === 0) {
    drawSpans(frame, rect.x, rect.y + SERVICES_HEAD, rect.columns, [span('The config has none. Add one with postgres() or redis(): https://shipnode.dev/docs/', ink(look.soft))]);
    return;
  }
  const shown = Math.max(1, Math.floor((rect.rows - SERVICES_HEAD) / SERVICE_ROWS));
  view.services.slice(view.scroll, view.scroll + shown).forEach((service, index) => {
    const { tone, text: state } = service.state;
    const body = card(frame, { ...rect, y: rect.y + SERVICES_HEAD + index * SERVICE_ROWS, rows: Math.min(SERVICE_ROWS, rect.rows - SERVICES_HEAD) });
    drawDiscs(frame, body.x, body.y, tone === 'ok');
    const area: Rect = { ...body, x: body.x + 9, columns: body.columns - 9 };
    drawEnds(frame, { ...area, rows: 1 }, [span(service.name, { bold: true }), span(`  on ${service.server}`, ink(look.faint))], [span(`${toneDot(tone)} ${state}`, ink(toneColor(tone)))]);
    const parts = [service.image, service.cluster === undefined ? '' : `replicated (${service.cluster})`].filter((part) => part !== '');
    drawSpans(frame, area.x, area.y + 1, area.columns, [span(parts.join(` ${glyph.sep} `), ink(look.soft))]);
    drawButtons(frame, controls, { ...area, y: area.y + 3, rows: Math.min(1, Math.max(0, area.rows - 3)) }, view.buttonsOf(service));
  });
  drawMore(frame, rect.x, rect.y + rect.rows - 1, view.services.length - view.scroll - shown);
}
