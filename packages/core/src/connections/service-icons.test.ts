import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import { SERVICE_ICON_FILES } from "@rome/api-types/service-icon-files";
import { serviceIconUrls } from "@rome/api-types/service-icons";
import {
  darkServiceIcon,
  SERVICE_ICON_PNGS,
  SERVICE_ICON_SOURCES,
  serviceIconHash,
} from "./service-icons.js";

const sources = readdirSync(SERVICE_ICON_SOURCES)
  .filter((name) => name.endsWith(".svg"))
  .map((name) => name.slice(0, -".svg".length))
  .sort();

describe("service icons", () => {
  it("lists every SVG, rendered from its current source (run `pnpm service-icons` after a change)", () => {
    expect(Object.keys(SERVICE_ICON_FILES).sort()).toEqual(sources);
    for (const id of sources) {
      const svg = readFileSync(join(SERVICE_ICON_SOURCES, `${id}.svg`), "utf8");
      expect({ id, source: SERVICE_ICON_FILES[id].source }).toEqual({
        id,
        source: serviceIconHash(svg),
      });
      // A dark file exactly where the dark tile differs.
      expect({ id, dark: darkServiceIcon(svg) !== svg }).toEqual({
        id,
        dark: SERVICE_ICON_FILES[id].dark !== undefined,
      });
    }
  });

  it("ships each listed PNG with the hash its URL carries, and no other", () => {
    const expected: string[] = [];
    for (const [id, files] of Object.entries(SERVICE_ICON_FILES)) {
      const light = readFileSync(join(SERVICE_ICON_PNGS, `${id}.png`));
      expect({ id, hash: serviceIconHash(light) }).toEqual({ id, hash: files.light });
      expected.push(`${id}.png`);
      if (files.dark) {
        const dark = readFileSync(join(SERVICE_ICON_PNGS, `${id}-dark.png`));
        expect({ id, hash: serviceIconHash(dark) }).toEqual({ id, hash: files.dark });
        expected.push(`${id}-dark.png`);
      }
    }
    expect(readdirSync(SERVICE_ICON_PNGS).sort()).toEqual(expected.sort());
  });

  it("swaps the theme's colors for their dark values and keeps brand colors", () => {
    expect(darkServiceIcon('<rect fill="#1A130F" stroke="#ece6de"/><path fill="#f4f3ef"/>')).toBe(
      '<rect fill="#f4f3ef" stroke="#37322f"/><path fill="#0b0907"/>',
    );
    expect(darkServiceIcon('<rect fill="#229ED9"/><path fill="#ffffff"/>')).toBe(
      '<rect fill="#229ED9"/><path fill="#ffffff"/>',
    );
  });
});

describe("serviceIconUrls", () => {
  it("points at the light PNG, and the dark one where it differs", () => {
    const github = SERVICE_ICON_FILES["brand-github"];
    expect(serviceIconUrls("brand:github")).toEqual({
      iconUrl: `/service-icons/brand-github.png?v=${github.light}`,
      iconDarkUrl: `/service-icons/brand-github-dark.png?v=${github.dark}`,
    });
    const telegram = SERVICE_ICON_FILES["brand-telegram"];
    expect(serviceIconUrls("brand:telegram")).toEqual({
      iconUrl: `/service-icons/brand-telegram.png?v=${telegram.light}`,
    });
  });

  it("draws a service with the mark it shares", () => {
    expect(serviceIconUrls("brand:slack_app")).toEqual(serviceIconUrls("brand:slack"));
    expect(serviceIconUrls("brand:discord_app")).toEqual(serviceIconUrls("brand:discord"));
    expect(serviceIconUrls("brand:telegram_user")).toEqual(serviceIconUrls("brand:telegram"));
  });

  it("has no URL for a mark this instance does not have", () => {
    expect(serviceIconUrls(null)).toEqual({ iconUrl: null });
    expect(serviceIconUrls("brand:unknown")).toEqual({ iconUrl: null });
    expect(serviceIconUrls("glyph:toString")).toEqual({ iconUrl: null });
    expect(serviceIconUrls("plain")).toEqual({ iconUrl: null });
  });
});
