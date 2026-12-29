import { text, widthOf, type Frame, type Rect } from '../../vendor/tui.js';
import { card, ink, look, mix, surface } from './look.js';

interface Control {
  id: string;
  rect: Rect;
  run: () => void;
}

export type Direction = 'up' | 'down' | 'left' | 'right';

/**
 * Everything on screen that takes a click, collected while a frame is drawn.
 *
 * One control is active: the one under the pointer, or the one the arrow keys
 * reached. Both go through here, so whatever can be clicked works from the
 * keyboard too.
 */
export class Controls {
  private items: Control[] = [];
  activeId: string | null = null;

  reset(): void {
    this.items = [];
  }

  /** Registers a control and says whether it is the active one. Later ones are on top. */
  add(id: string, rect: Rect, run: () => void): boolean {
    this.items.push({ id, rect, run });
    return this.activeId === id;
  }

  at(x: number, y: number): string | null {
    return this.under(x, y)?.id ?? null;
  }

  press(x: number, y: number): boolean {
    const control = this.under(x, y);
    if (control === undefined) {
      return false;
    }
    this.activeId = control.id;
    control.run();
    return true;
  }

  pressActive(): boolean {
    const control = this.active();
    control?.run();
    return control !== undefined;
  }

  /** To the nearest control in a direction. False when there is none, so the page can scroll instead. */
  move(direction: Direction): boolean {
    const from = this.active();
    if (from === undefined) {
      this.activeId = this.items[0]?.id ?? null;
      return this.items.length > 0;
    }
    const vertical = direction === 'up' || direction === 'down';
    const sign = direction === 'down' || direction === 'right' ? 1 : -1;
    let best: { id: string; cost: number } | null = null;
    for (const item of this.items) {
      const dx = item.rect.x - from.rect.x;
      const dy = item.rect.y - from.rect.y;
      const along = (vertical ? dy : dx) * sign;
      // Left and right stay on the line; up and down take the nearest column.
      if (along <= 0 || (!vertical && dy !== 0)) {
        continue;
      }
      const cost = vertical ? along * 1000 + Math.abs(dx) : along;
      if (best === null || cost < best.cost) {
        best = { id: item.id, cost };
      }
    }
    if (best === null) {
      return false;
    }
    this.activeId = best.id;
    return true;
  }

  /** Tab order is drawing order. */
  step(delta: 1 | -1): void {
    if (this.items.length === 0) {
      return;
    }
    const at = this.items.findIndex((item) => item.id === this.activeId);
    const next = at === -1 ? (delta === 1 ? 0 : this.items.length - 1) : (at + delta + this.items.length) % this.items.length;
    this.activeId = this.items[next].id;
  }

  private active(): Control | undefined {
    return this.items.find((item) => item.id === this.activeId);
  }

  private under(x: number, y: number): Control | undefined {
    return [...this.items].reverse().find(({ rect }) => x >= rect.x && x < rect.x + rect.columns && y >= rect.y && y < rect.y + rect.rows);
  }
}

export interface Button {
  id: string;
  label: string;
  run: () => void;
  kind?: 'primary' | 'normal' | 'danger';
  disabled?: boolean;
}

export function buttonWidth(button: Pick<Button, 'label'>, tall = false): number {
  return widthOf(button.label) + (tall ? 6 : 4);
}

/** Rows of a tall button: half a row above and below its label. */
export const TALL_ROWS = 3;

function buttonLook(button: Button, active: boolean): { fill: string; label: string } {
  if (button.disabled === true) {
    return { fill: look.card, label: look.faint };
  }
  switch (button.kind) {
    case 'primary':
      return { fill: active ? look.accentHot : look.accent, label: look.onAccent };
    case 'danger':
      return { fill: active ? mix(look.bad, look.text, 0.25) : look.bad, label: look.onAccent };
    default:
      return active ? { fill: look.text, label: look.bg } : { fill: look.raised, label: look.text };
  }
}

/** Buttons side by side, as many as fit. A rect three rows tall gets tall ones. Returns the column after the last. */
export function drawButtons(frame: Frame, controls: Controls, rect: Rect, buttons: readonly Button[]): number {
  let x = rect.x;
  if (rect.rows <= 0) {
    return x;
  }
  const tall = rect.rows >= TALL_ROWS;
  for (const button of buttons) {
    const columns = buttonWidth(button, tall);
    if (x + columns > rect.x + rect.columns) {
      break;
    }
    const spot: Rect = { x, y: rect.y, columns, rows: tall ? TALL_ROWS : 1 };
    const active = button.disabled !== true && controls.add(button.id, spot, button.run);
    const { fill, label } = buttonLook(button, active);
    const weight = { bold: button.kind === 'primary' || button.kind === 'danger' || active };
    const words = `${tall ? '   ' : '  '}${button.label}${tall ? '   ' : '  '}`;
    if (tall) {
      card(frame, spot, fill);
    } else {
      surface(frame, spot, fill);
    }
    text(frame, x, spot.y + (tall ? 1 : 0), words, ink(label, weight));
    x += columns + 1;
  }
  return x;
}

export function drawButtonsRight(frame: Frame, controls: Controls, rect: Rect, buttons: readonly Button[]): number {
  const tall = rect.rows >= TALL_ROWS;
  let shown = [...buttons];
  const width = (): number => shown.reduce((sum, button) => sum + buttonWidth(button, tall) + 1, -1);
  while (shown.length > 0 && width() > rect.columns) {
    shown = shown.slice(1);
  }
  const columns = Math.max(0, width());
  drawButtons(frame, controls, { ...rect, x: rect.x + rect.columns - columns, columns }, shown);
  return columns;
}

export interface Tab {
  id: string;
  label: string;
  selected: boolean;
  run: () => void;
}

/** Names on one line, with a bar under the open one. Takes two rows. */
export function drawTabs(frame: Frame, controls: Controls, x: number, y: number, tabs: readonly Tab[]): number {
  let at = x;
  for (const tab of tabs) {
    const columns = widthOf(tab.label);
    const active = controls.add(tab.id, { x: at, y, columns: columns + 2, rows: 1 }, tab.run);
    text(frame, at, y, tab.label, ink(tab.selected || active ? look.text : look.soft, { bold: tab.selected }));
    if (tab.selected || active) {
      text(frame, at, y + 1, '▔'.repeat(columns), ink(tab.selected ? look.accent : look.faint));
    }
    at += columns + 3;
  }
  return at;
}

/** A word that opens something. */
export function drawLink(frame: Frame, controls: Controls, x: number, y: number, label: string, id: string, run: () => void): number {
  const active = controls.add(id, { x, y, columns: widthOf(label), rows: 1 }, run);
  return text(frame, x, y, label, ink(active ? look.accent : look.blue, { underline: active }));
}
