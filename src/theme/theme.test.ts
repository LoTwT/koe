import { expect, test } from "nsh/test";
import {
  ALL_VECTOR_ICON_NAMES,
  drawVectorIcon,
  INK_DARK_PALETTE,
  LAYOUT,
  PAPER_LIGHT_PALETTE,
  RADIUS,
  resolveAppearance,
  resolveTheme,
  SPACING,
  type VectorIconDrawContext,
} from "./index.ts";

test("A1 theme tokens match @ayingott/theme Paper & Ink dual-channel specification", () => {
  // Paper Light surfaces
  expect(PAPER_LIGHT_PALETTE.surface.bg).toBe("#F8F8F7");
  expect(PAPER_LIGHT_PALETTE.surface.surface).toBe("#FDFCFB");
  expect(PAPER_LIGHT_PALETTE.surface.text).toBe("#161615");

  // Paper Light JA Lavender & EN Mint
  expect(PAPER_LIGHT_PALETTE.channels.ja).toMatchObject({
    accent: "#66569D",
    accentFill: "#C7B6F5",
    accentOn: "#3D345D",
    accentSoft: "#EEE8FF",
  });
  expect(PAPER_LIGHT_PALETTE.channels.en).toMatchObject({
    accent: "#1D6F55",
    accentFill: "#84DFBD",
    accentOn: "#18493B",
    accentSoft: "#D9F7EA",
  });

  // Ink Dark surfaces
  expect(INK_DARK_PALETTE.surface.bg).toBe("#131318");
  expect(INK_DARK_PALETTE.surface.surface).toBe("#222127");
  expect(INK_DARK_PALETTE.surface.text).toBe("#E8E7EC");

  // Ink Dark JA Lavender & EN Mint
  expect(INK_DARK_PALETTE.channels.ja).toMatchObject({
    accent: "#C7B6F5",
    accentFill: "#66569D",
    accentOn: "#FFFFFF",
    accentSoft: "#2C2644",
  });
  expect(INK_DARK_PALETTE.channels.en).toMatchObject({
    accent: "#84DFBD",
    accentFill: "#1D6F55",
    accentOn: "#FFFFFF",
    accentSoft: "#103328",
  });

  // 4px spacing grid, radii, and desktop shell geometry
  expect(SPACING[1]).toBe(4);
  expect(SPACING[4]).toBe(16);
  expect(RADIUS.md).toBe(8);
  expect(RADIUS.lg).toBe(12);
  expect(LAYOUT.desktopBreakpoint).toBe(900);
  expect(LAYOUT.sidebarWidth).toBe(248);
  expect(LAYOUT.syncDotSize).toBe(7);
});

test("Q1 theme preference resolution and strict channel scope isolation", () => {
  expect(resolveAppearance("system", "light")).toBe("light");
  expect(resolveAppearance("system", "dark")).toBe("dark");
  expect(resolveAppearance("light", "dark")).toBe("light");
  expect(resolveAppearance("dark", "light")).toBe("dark");

  const paperJa = resolveTheme("light", "ja");
  const paperEn = resolveTheme("light", "en");
  expect(paperJa.channel.accent).toBe("#66569D");
  expect(paperEn.channel.accent).toBe("#1D6F55");
  expect(paperJa.channel.accentFill).not.toBe(paperEn.channel.accentFill);

  const inkEn = resolveTheme("dark", "en");
  expect(inkEn.appearanceLabel).toBe("Ink");
  expect(inkEn.channel.accentSoft).toBe("#103328");
  expect(inkEn.semantic.sync).toBe("#84DFBD");
});

test("PR-C6 R3 regression: VectorIcon draws all 11 icons using pure Canvas2D primitives with zero Path2D dependency", () => {
  expect(ALL_VECTOR_ICON_NAMES.length).toBe(11);

  const g = globalThis as Record<string, unknown>;
  const prevDescriptor = Object.getOwnPropertyDescriptor(g, "Path2D");
  let path2DAccessed = false;

  try {
    Object.defineProperty(g, "Path2D", {
      configurable: true,
      get() {
        path2DAccessed = true;
        throw new ReferenceError("Path2D is not defined");
      },
    });

    for (const name of ALL_VECTOR_ICON_NAMES) {
      let beginPathCount = 0;
      let strokeCount = 0;
      let fillCount = 0;
      let saveCount = 0;
      let restoreCount = 0;

      const mockCx: VectorIconDrawContext = {
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        lineCap: "butt",
        lineJoin: "miter",
        save() {
          saveCount += 1;
        },
        restore() {
          restoreCount += 1;
        },
        scale() {},
        beginPath() {
          beginPathCount += 1;
        },
        closePath() {},
        moveTo() {},
        lineTo() {},
        quadraticCurveTo() {},
        arc() {},
        fill() {
          fillCount += 1;
        },
        stroke() {
          strokeCount += 1;
        },
      };

      drawVectorIcon(mockCx, name, 14, 14, "#66569D");

      expect(path2DAccessed).toBe(false);
      expect(saveCount).toBe(1);
      expect(restoreCount).toBe(1);
      expect(beginPathCount).toBeGreaterThanOrEqual(1);
      if (name === "play") {
        expect(fillCount).toBeGreaterThanOrEqual(1);
        expect(mockCx.fillStyle).toBe("#66569D");
      } else {
        expect(strokeCount).toBeGreaterThanOrEqual(1);
        expect(mockCx.strokeStyle).toBe("#66569D");
      }
    }
  } finally {
    if (prevDescriptor) {
      Object.defineProperty(g, "Path2D", prevDescriptor);
    } else {
      delete g.Path2D;
    }
  }
});
