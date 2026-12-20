import { Canvas, type CanvasRenderingContext2D } from "nsh";

export type VectorIconName =
  | "play"
  | "replay"
  | "sound"
  | "grid"
  | "sun"
  | "moon"
  | "settings"
  | "eye"
  | "eyeOff"
  | "sync"
  | "close";

export const ALL_VECTOR_ICON_NAMES: readonly VectorIconName[] = [
  "play",
  "replay",
  "sound",
  "grid",
  "sun",
  "moon",
  "settings",
  "eye",
  "eyeOff",
  "sync",
  "close",
] as const;

export interface VectorIconProps {
  readonly name: VectorIconName;
  readonly size?: number;
  readonly color: string;
  readonly strokeWidth?: number;
  readonly testID?: string;
}

export interface VectorIconDrawContext {
  fillStyle: string;
  strokeStyle: string;
  lineWidth: number;
  lineCap: "butt" | "round" | "square";
  lineJoin: "miter" | "round" | "bevel";
  save(): void;
  restore(): void;
  scale(x: number, y: number): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void;
  arc(
    x: number,
    y: number,
    radius: number,
    startAngle: number,
    endAngle: number,
    counterclockwise?: boolean,
  ): void;
  fill(): void;
  stroke(): void;
}

const DEFAULT_STROKE_WIDTHS: Readonly<Record<VectorIconName, number>> = {
  play: 0,
  replay: 1.6,
  sound: 1.6,
  grid: 1.5,
  sun: 1.5,
  moon: 1.5,
  settings: 1.5,
  eye: 1.5,
  eyeOff: 1.5,
  sync: 1.6,
  close: 1.6,
};

const ICON_VIEWBOX: Readonly<Record<VectorIconName, number>> = {
  play: 12,
  replay: 16,
  sound: 16,
  grid: 16,
  sun: 16,
  moon: 16,
  settings: 16,
  eye: 16,
  eyeOff: 16,
  sync: 16,
  close: 16,
};

function traceRoundedRect(
  cx: VectorIconDrawContext,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  cx.beginPath();
  cx.moveTo(x + r, y);
  cx.lineTo(x + w - r, y);
  cx.quadraticCurveTo(x + w, y, x + w, y + r);
  cx.lineTo(x + w, y + h - r);
  cx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  cx.lineTo(x + r, y + h);
  cx.quadraticCurveTo(x, y + h, x, y + h - r);
  cx.lineTo(x, y + r);
  cx.quadraticCurveTo(x, y, x + r, y);
  cx.closePath();
}

function drawGearOutline(cx: VectorIconDrawContext): void {
  const centerX = 8;
  const centerY = 8;
  const innerR = 4.3;
  const outerR = 6.1;
  const teeth = 8;
  const step = (Math.PI * 2) / teeth;

  cx.beginPath();
  for (let i = 0; i < teeth; i += 1) {
    const base = i * step - Math.PI / 2;
    const a0 = base - step * 0.28;
    const a1 = base - step * 0.14;
    const a2 = base + step * 0.14;
    const a3 = base + step * 0.28;

    const p0x = centerX + Math.cos(a0) * innerR;
    const p0y = centerY + Math.sin(a0) * innerR;
    const p1x = centerX + Math.cos(a1) * outerR;
    const p1y = centerY + Math.sin(a1) * outerR;
    const p2x = centerX + Math.cos(a2) * outerR;
    const p2y = centerY + Math.sin(a2) * outerR;
    const p3x = centerX + Math.cos(a3) * innerR;
    const p3y = centerY + Math.sin(a3) * innerR;

    if (i === 0) {
      cx.moveTo(p0x, p0y);
    } else {
      cx.lineTo(p0x, p0y);
    }
    cx.lineTo(p1x, p1y);
    cx.lineTo(p2x, p2y);
    cx.lineTo(p3x, p3y);
  }
  cx.closePath();
  cx.stroke();
}

/**
 * Draws a monochrome geometric icon using strictly standard Canvas 2D primitives
 * (zero `Path2D` dependency across macOS CGContext, Android Canvas, and Web).
 */
export function drawVectorIcon(
  cx: VectorIconDrawContext,
  name: VectorIconName,
  width: number,
  height: number,
  color: string,
  strokeWidth?: number,
): void {
  const viewBox = ICON_VIEWBOX[name];
  const scale = Math.min(width, height) / viewBox;

  cx.save();
  cx.scale(scale, scale);

  if (name === "play") {
    cx.fillStyle = color;
    cx.beginPath();
    cx.moveTo(3.1, 2.2);
    cx.lineTo(9.8, 6);
    cx.lineTo(3.1, 9.8);
    cx.closePath();
    cx.fill();
    cx.restore();
    return;
  }

  cx.strokeStyle = color;
  cx.lineWidth = strokeWidth ?? DEFAULT_STROKE_WIDTHS[name];
  cx.lineCap = "round";
  cx.lineJoin = "round";

  switch (name) {
    case "replay": {
      cx.beginPath();
      cx.arc(8, 8, 4.8, Math.PI * 1.05, Math.PI * 0.72, false);
      cx.stroke();

      cx.beginPath();
      cx.moveTo(3, 4.2);
      cx.lineTo(3, 7.5);
      cx.lineTo(6.3, 7.5);
      cx.stroke();
      break;
    }

    case "sound": {
      cx.beginPath();
      cx.moveTo(2.5, 6);
      cx.lineTo(5.3, 6);
      cx.lineTo(8.8, 3.2);
      cx.lineTo(8.8, 12.8);
      cx.lineTo(5.3, 10);
      cx.lineTo(2.5, 10);
      cx.closePath();
      cx.stroke();

      cx.beginPath();
      cx.arc(8.8, 8, 3.2, -Math.PI * 0.28, Math.PI * 0.28, false);
      cx.stroke();

      cx.beginPath();
      cx.arc(8.8, 8, 5.5, -Math.PI * 0.3, Math.PI * 0.3, false);
      cx.stroke();
      break;
    }

    case "grid": {
      traceRoundedRect(cx, 2.5, 2.5, 4.2, 4.2, 1);
      cx.stroke();
      traceRoundedRect(cx, 9.3, 2.5, 4.2, 4.2, 1);
      cx.stroke();
      traceRoundedRect(cx, 2.5, 9.3, 4.2, 4.2, 1);
      cx.stroke();
      traceRoundedRect(cx, 9.3, 9.3, 4.2, 4.2, 1);
      cx.stroke();
      break;
    }

    case "sun": {
      cx.beginPath();
      cx.arc(8, 8, 2.8, 0, Math.PI * 2, false);
      cx.stroke();

      const rays: readonly (readonly [number, number, number, number])[] = [
        [8, 1.8, 8, 3.2],
        [8, 12.8, 8, 14.2],
        [1.8, 8, 3.2, 8],
        [12.8, 8, 14.2, 8],
        [3.6, 3.6, 4.6, 4.6],
        [11.4, 11.4, 12.4, 12.4],
        [12.4, 3.6, 11.4, 4.6],
        [4.6, 11.4, 3.6, 12.4],
      ];
      cx.beginPath();
      for (const [x1, y1, x2, y2] of rays) {
        cx.moveTo(x1, y1);
        cx.lineTo(x2, y2);
      }
      cx.stroke();
      break;
    }

    case "moon": {
      // Exact crescent formed by two intersecting r=5.4 circles at (6.2, 2.8) and (13.2, 9.8).
      cx.beginPath();
      cx.arc(8.174, 7.826, 5.4, -1.946, 0.374, true);
      cx.arc(11.226, 4.774, 5.4, 1.196, 3.516, false);
      cx.closePath();
      cx.stroke();
      break;
    }

    case "settings": {
      drawGearOutline(cx);
      cx.beginPath();
      cx.arc(8, 8, 2.1, 0, Math.PI * 2, false);
      cx.stroke();
      break;
    }

    case "eye": {
      cx.beginPath();
      cx.moveTo(1.8, 8);
      cx.quadraticCurveTo(8, 2.2, 14.2, 8);
      cx.quadraticCurveTo(8, 13.8, 1.8, 8);
      cx.closePath();
      cx.stroke();

      cx.beginPath();
      cx.arc(8, 8, 1.8, 0, Math.PI * 2, false);
      cx.stroke();
      break;
    }

    case "eyeOff": {
      cx.beginPath();
      cx.moveTo(6.2, 4.3);
      cx.quadraticCurveTo(10.6, 3.6, 14.2, 8);
      cx.quadraticCurveTo(12.8, 9.7, 11.3, 10.6);
      cx.stroke();

      cx.beginPath();
      cx.moveTo(9.8, 11.7);
      cx.quadraticCurveTo(5.4, 12.4, 1.8, 8);
      cx.quadraticCurveTo(3.1, 6.4, 4.6, 5.4);
      cx.stroke();

      cx.beginPath();
      cx.moveTo(2.2, 2.2);
      cx.lineTo(13.8, 13.8);
      cx.stroke();
      break;
    }

    case "sync": {
      cx.beginPath();
      cx.arc(8, 8, 5, Math.PI, Math.PI * 1.75, false);
      cx.stroke();
      cx.beginPath();
      cx.moveTo(13, 3);
      cx.lineTo(13, 6);
      cx.lineTo(10, 6);
      cx.stroke();

      cx.beginPath();
      cx.arc(8, 8, 5, 0, Math.PI * 0.75, false);
      cx.stroke();
      cx.beginPath();
      cx.moveTo(3, 13);
      cx.lineTo(3, 10);
      cx.lineTo(6, 10);
      cx.stroke();
      break;
    }

    case "close": {
      cx.beginPath();
      cx.moveTo(4, 4);
      cx.lineTo(12, 12);
      cx.moveTo(12, 4);
      cx.lineTo(4, 12);
      cx.stroke();
      break;
    }
  }

  cx.restore();
}

export function VectorIcon(props: VectorIconProps) {
  const size = () => props.size ?? 14;
  return (
    <Canvas
      testID={props.testID}
      style={{
        width: size(),
        height: size(),
        pointerEvents: "none",
      }}
      draw={(cx: CanvasRenderingContext2D, canvasSize) => {
        const w = canvasSize.width || size();
        const h = canvasSize.height || size();
        drawVectorIcon(
          cx as unknown as VectorIconDrawContext,
          props.name,
          w,
          h,
          props.color,
          props.strokeWidth,
        );
      }}
    />
  );
}
