import type { Frame, Rect } from '../../../vendor/tui.js';
import { drawPanel, drawSpans, span } from '../../monitor/draw.js';
import { glyph, style } from '../../monitor/theme.js';
import { drawButtons, drawButtonsRight, type Button, type Controls } from '../controls.js';
import type { Service } from '../services.js';

export const SERVICE_ROWS = 4;

export interface ServicesView {
  services: readonly Service[];
  scroll: number;
  buttonsOf: (service: Service) => readonly Button[];
  /** For the whole workspace: backups. */
  buttons: readonly Button[];
}

export function drawServices(frame: Frame, rect: Rect, controls: Controls, view: ServicesView): void {
  const head: Rect = { x: rect.x + 1, y: rect.y, columns: rect.columns - 2, rows: 1 };
  drawButtonsRight(frame, controls, head, view.buttons);
  drawSpans(frame, head.x, head.y, Math.floor(head.columns / 2), [span('Databases and other containers next to your apps', style.muted)]);
  if (view.services.length === 0) {
    drawSpans(frame, head.x, head.y + 2, head.columns, [span("The config has none. Add one with postgres() or redis(): https://shipnode.dev/docs/", style.muted)]);
    return;
  }
  const shown = Math.max(1, Math.floor((rect.rows - 2) / SERVICE_ROWS));
  view.services.slice(view.scroll, view.scroll + shown).forEach((service, index) => {
    const { tone, text } = service.state;
    const body = drawPanel(frame, { ...rect, y: rect.y + 2 + index * SERVICE_ROWS, rows: Math.min(SERVICE_ROWS, rect.rows - 2) }, {
      title: service.name,
      subtitle: [span(`on ${service.server}`, style.muted)],
      right: [span(`${tone === 'ok' ? glyph.ok : tone === 'muted' ? glyph.unknown : glyph.degraded} ${text}`, style[tone])],
    });
    const parts = [service.image, service.cluster === undefined ? '' : `replicated (${service.cluster})`].filter((part) => part !== '');
    drawSpans(frame, body.x, body.y, body.columns, [span(parts.join(` ${glyph.sep} `), style.muted)]);
    drawButtons(frame, controls, { ...body, y: body.y + 1, rows: Math.max(0, body.rows - 1) }, view.buttonsOf(service));
  });
  const hidden = view.services.length - view.scroll - shown;
  if (hidden > 0) {
    drawSpans(frame, head.x, rect.y + rect.rows - 1, head.columns, [span(`↓ ${hidden} more, scroll`, style.muted)]);
  }
}
