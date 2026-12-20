import { Canvas, Path2D } from "nsh";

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

export interface VectorIconProps {
  readonly name: VectorIconName;
  readonly size?: number;
  readonly color: string;
  readonly strokeWidth?: number;
  readonly testID?: string;
}

interface VectorIconSpec {
  readonly viewBox: number;
  readonly mode: "fill" | "stroke";
  readonly defaultStrokeWidth: number;
  readonly paths?: readonly string[];
  readonly circles?: readonly {
    readonly cx: number;
    readonly cy: number;
    readonly r: number;
  }[];
  readonly rects?: readonly {
    readonly x: number;
    readonly y: number;
    readonly w: number;
    readonly h: number;
    readonly r: number;
  }[];
}

const ICON_SPECS: Readonly<Record<VectorIconName, VectorIconSpec>> = {
  play: {
    viewBox: 12,
    mode: "fill",
    defaultStrokeWidth: 0,
    paths: [
      "M3 2.2v7.6a.6.6 0 0 0 .92.51l6.2-3.8a.6.6 0 0 0 0-1.02l-6.2-3.8A.6.6 0 0 0 3 2.2Z",
    ],
  },
  replay: {
    viewBox: 16,
    mode: "stroke",
    defaultStrokeWidth: 1.6,
    paths: [
      "M3.2 7.5A4.8 4.8 0 1 1 4.6 11",
      "M3 4.2v3.3h3.3",
    ],
  },
  sound: {
    viewBox: 16,
    mode: "stroke",
    defaultStrokeWidth: 1.6,
    paths: [
      "M2.5 6h2.8l3.5-2.8v9.6L5.3 10H2.5V6Z",
      "M11.3 5.6a3.5 3.5 0 0 1 0 4.8",
      "M13.2 3.8a6 6 0 0 1 0 8.4",
    ],
  },
  grid: {
    viewBox: 16,
    mode: "stroke",
    defaultStrokeWidth: 1.5,
    rects: [
      { x: 2.5, y: 2.5, w: 4.2, h: 4.2, r: 1 },
      { x: 9.3, y: 2.5, w: 4.2, h: 4.2, r: 1 },
      { x: 2.5, y: 9.3, w: 4.2, h: 4.2, r: 1 },
      { x: 9.3, y: 9.3, w: 4.2, h: 4.2, r: 1 },
    ],
  },
  sun: {
    viewBox: 16,
    mode: "stroke",
    defaultStrokeWidth: 1.5,
    circles: [{ cx: 8, cy: 8, r: 2.8 }],
    paths: [
      "M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1",
    ],
  },
  moon: {
    viewBox: 16,
    mode: "stroke",
    defaultStrokeWidth: 1.5,
    paths: ["M13.2 9.8A5.4 5.4 0 0 1 6.2 2.8a5.4 5.4 0 1 0 7 7Z"],
  },
  settings: {
    viewBox: 16,
    mode: "stroke",
    defaultStrokeWidth: 1.5,
    circles: [{ cx: 8, cy: 8, r: 2.2 }],
    paths: [
      "M12.9 9.7a1.2 1.2 0 0 0 .24 1.32l.04.04a1.45 1.45 0 1 1-2.05 2.05l-.04-.04a1.2 1.2 0 0 0-1.32-.24 1.2 1.2 0 0 0-.73 1.1v.12a1.45 1.45 0 1 1-2.9 0v-.06a1.2 1.2 0 0 0-.79-1.1 1.2 1.2 0 0 0-1.32.24l-.04.04a1.45 1.45 0 1 1-2.05-2.05l.04-.04a1.2 1.2 0 0 0 .24-1.32 1.2 1.2 0 0 0-1.1-.73h-.12a1.45 1.45 0 1 1 0-2.9h.06a1.2 1.2 0 0 0 1.1-.79 1.2 1.2 0 0 0-.24-1.32l-.04-.04a1.45 1.45 0 1 1 2.05-2.05l.04.04a1.2 1.2 0 0 0 1.32.24h.06a1.2 1.2 0 0 0 .73-1.1v-.12a1.45 1.45 0 1 1 2.9 0v.06a1.2 1.2 0 0 0 .73 1.1 1.2 1.2 0 0 0 1.32-.24l.04-.04a1.45 1.45 0 1 1 2.05 2.05l-.04.04a1.2 1.2 0 0 0-.24 1.32v.06a1.2 1.2 0 0 0 1.1.73h.12a1.45 1.45 0 1 1 0 2.9h-.06a1.2 1.2 0 0 0-1.1.73Z",
    ],
  },
  eye: {
    viewBox: 16,
    mode: "stroke",
    defaultStrokeWidth: 1.5,
    paths: ["M1.8 8s2.4-4 6.2-4 6.2 4 6.2 4-2.4 4-6.2 4-6.2-4-6.2-4Z"],
    circles: [{ cx: 8, cy: 8, r: 1.8 }],
  },
  eyeOff: {
    viewBox: 16,
    mode: "stroke",
    defaultStrokeWidth: 1.5,
    paths: [
      "M6.5 4.2A6.6 6.6 0 0 1 8 4c3.8 0 6.2 4 6.2 4a11 11 0 0 1-2 2.4",
      "M9.7 11.7A6.4 6.4 0 0 1 8 12c-3.8 0-6.2-4-6.2-4a11.3 11.3 0 0 1 2.4-2.8",
      "M2.2 2.2l11.6 11.6",
    ],
  },
  sync: {
    viewBox: 16,
    mode: "stroke",
    defaultStrokeWidth: 1.6,
    paths: [
      "M3 8a5 5 0 0 1 8.5-3.5L13 6",
      "M13 3v3h-3",
      "M13 8a5 5 0 0 1-8.5 3.5L3 10",
      "M3 13v-3h3",
    ],
  },
  close: {
    viewBox: 16,
    mode: "stroke",
    defaultStrokeWidth: 1.6,
    paths: ["M4 4l8 8", "M12 4l-8 8"],
  },
};

const PATH_CACHE = new Map<VectorIconName, readonly Path2D[]>();

function getCachedPaths(name: VectorIconName): readonly Path2D[] {
  const cached = PATH_CACHE.get(name);
  if (cached !== undefined) {
    return cached;
  }
  const spec = ICON_SPECS[name];
  const built: Path2D[] = [];
  if (spec.paths) {
    for (const d of spec.paths) {
      built.push(new Path2D(d));
    }
  }
  if (spec.circles) {
    for (const c of spec.circles) {
      const p = new Path2D();
      p.arc(c.cx, c.cy, c.r, 0, Math.PI * 2);
      built.push(p);
    }
  }
  if (spec.rects) {
    for (const r of spec.rects) {
      const p = new Path2D();
      p.roundRect(r.x, r.y, r.w, r.h, r.r);
      built.push(p);
    }
  }
  PATH_CACHE.set(name, built);
  return built;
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
      draw={(cx, canvasSize) => {
        const iconName = props.name;
        const spec = ICON_SPECS[iconName];
        const paths = getCachedPaths(iconName);
        const w = canvasSize.width || size();
        const h = canvasSize.height || size();
        const scale = Math.min(w, h) / spec.viewBox;

        cx.save();
        cx.scale(scale, scale);

        if (spec.mode === "fill") {
          cx.fillStyle = props.color;
          for (const path of paths) {
            cx.fill(path);
          }
        } else {
          cx.strokeStyle = props.color;
          cx.lineWidth = props.strokeWidth ?? spec.defaultStrokeWidth;
          cx.lineCap = "round";
          cx.lineJoin = "round";
          for (const path of paths) {
            cx.stroke(path);
          }
        }

        cx.restore();
      }}
    />
  );
}
