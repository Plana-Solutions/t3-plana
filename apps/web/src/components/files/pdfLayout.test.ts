import { describe, expect, it } from "vite-plus/test";
import {
  currentPdfPage,
  pdfFindMatchRuns,
  pdfFindNeedle,
  pdfFindPageText,
  pdfFindPages,
  pdfPageOffsets,
  pdfPageScrollTop,
  visiblePdfPages,
} from "./pdfLayout";

describe("mixed-height page layout", () => {
  // A short banner page, a letter page, then a page half as tall as it is wide.
  const ratios = [140 / 612, 792 / 612, 306 / 612];
  const width = 612;
  const offsets = pdfPageOffsets(ratios, width);

  it("stacks pages with a gap before, between, and after them", () => {
    expect(offsets).toEqual([16, 172, 980, 1302]);
  });

  it("jumps to each page so that page becomes current", () => {
    for (const index of [0, 1, 2])
      expect(currentPdfPage(offsets, 3, pdfPageScrollTop(offsets, index))).toBe(index);
    expect(pdfPageScrollTop(offsets, 7)).toBe(0);
  });

  it("mounts pages within a viewport above and two below", () => {
    const indexes = (scrollTop: number, height: number) =>
      visiblePdfPages(ratios, offsets, scrollTop, height).map((page) => page.index);
    expect(indexes(0, 100)).toEqual([0, 1]);
    expect(indexes(1100, 100)).toEqual([2]);
    expect(indexes(1100, 900)).toEqual([1, 2]);
    // Page 2 starts 180px (1.8 viewports) below the visible bottom of 800.
    expect(indexes(700, 100)).toEqual([1, 2]);
    expect(visiblePdfPages(ratios, offsets, 0, 100)[0]).toEqual({ index: 0, ratio: ratios[0] });
  });
});

describe("pdfFindMatchRuns", () => {
  it("highlights every run a match spans when a word is split across spans", () => {
    expect(pdfFindMatchRuns(["Quarter", "ly outlook", " for Q3"], "quarterly OUTLOOK")).toEqual([
      true,
      true,
      false,
    ]);
  });

  it("finds the same pages the highlights do", () => {
    const pages = [
      "Q3 quarterly\noutlook ahead, the quar-\nterly report",
      "ΟΣ",
      "Quarterly report",
    ].map(pdfFindPageText);
    const find = (query: string) => pdfFindPages(pages, pdfFindNeedle(query));
    expect(find("Quarterly  OUTLOOK")).toEqual([0]);
    expect(find("quarterly report")).toEqual([0, 2]);
    expect(find("bud-get")).toEqual([]);
    expect(find(" ")).toEqual([]);

    expect(find("οσ")).toEqual([1]);
    expect(pdfFindMatchRuns(["Ο", "Σ"], "ΟΣ")).toEqual([true, true]);
  });
});
