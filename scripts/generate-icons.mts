// Generates the PWA icons in public/icons (T2.11). Run: node scripts/generate-icons.mts
// Full-bleed background with the mark inside the maskable safe zone (the inner 80%), so one file
// serves as `any` and `maskable`; iOS rounds the corners itself.
import { writeFileSync } from "node:fs";

import { ImageResponse } from "next/og.js";
import { createElement as h } from "react";

const BACKGROUND = "#171717"; // --primary (oklch 0.205 0 0)
const FOREGROUND = "#fafafa";

function mark(size: number) {
  const s = size * 0.46;
  return h(
    "div",
    {
      style: {
        width: size,
        height: size,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: BACKGROUND,
      },
    },
    h(
      "svg",
      { width: s, height: s, viewBox: "0 0 24 24", fill: "none" },
      h("rect", {
        x: 2.5,
        y: 2.5,
        width: 19,
        height: 19,
        rx: 5,
        stroke: FOREGROUND,
        strokeWidth: 2.2,
      }),
      h("path", {
        d: "M7.5 12.5l3 3 6-7",
        stroke: FOREGROUND,
        strokeWidth: 2.4,
        strokeLinecap: "round",
        strokeLinejoin: "round",
      }),
    ),
  );
}

for (const [name, size] of [
  ["icon-192.png", 192],
  ["icon-512.png", 512],
  ["apple-touch-icon.png", 180],
] as const) {
  const res = new ImageResponse(mark(size), { width: size, height: size });
  writeFileSync(`public/icons/${name}`, Buffer.from(await res.arrayBuffer()));
  console.log(name);
}
