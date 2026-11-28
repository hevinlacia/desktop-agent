import { describe, expect, it } from "vitest";
import { addImages, fileToPendingImage, imageFilesFromDataTransfer, MAX_IMAGES, type DataTransferLike, type PendingImage } from "./images";

function pngFile(size = 10): File {
  return new File([new Uint8Array(size)], "a.png", { type: "image/png" });
}

function textFile(): File {
  return new File(["hello"], "a.txt", { type: "text/plain" });
}

describe("imageFilesFromDataTransfer", () => {
  it("从 items 里取图片文件（剪贴板粘贴路径）", () => {
    const dt: DataTransferLike = {
      items: [
        { kind: "file", type: "image/png", getAsFile: () => pngFile() },
        { kind: "string", type: "text/plain", getAsFile: () => null },
      ],
    };
    const got = imageFilesFromDataTransfer(dt);
    expect(got).toHaveLength(1);
    expect(got[0]?.type).toBe("image/png");
  });

  it("items 无文件时兜底 files（部分拖拽来源）", () => {
    const dt: DataTransferLike = { items: [], files: [pngFile(), textFile()] };
    const got = imageFilesFromDataTransfer(dt);
    expect(got).toHaveLength(1);
  });

  it("空输入不炸", () => {
    expect(imageFilesFromDataTransfer(null)).toEqual([]);
    expect(imageFilesFromDataTransfer({})).toEqual([]);
  });
});

describe("fileToPendingImage", () => {
  it("图片转 base64 附件", async () => {
    const got = await fileToPendingImage(pngFile(4));
    expect("error" in got).toBe(false);
    if (!("error" in got)) {
      expect(got.mimeType).toBe("image/png");
      expect(got.preview.startsWith("data:image/png;base64,")).toBe(true);
      expect(got.data.length).toBeGreaterThan(0);
    }
  });

  it("非图片拒绝", async () => {
    const got = await fileToPendingImage(textFile());
    expect("error" in got).toBe(true);
  });

  it("超大图拒绝", async () => {
    const big = new File([new Uint8Array(9 * 1024 * 1024)], "big.png", { type: "image/png" });
    const got = await fileToPendingImage(big);
    expect("error" in got).toBe(true);
  });
});

describe("addImages", () => {
  const existing: PendingImage[] = [{ id: "x", data: "AA==", mimeType: "image/png", preview: "data:image/png;base64,AA==" }];

  it("正常追加", async () => {
    const { list, rejected } = await addImages(existing, [pngFile()]);
    expect(list).toHaveLength(2);
    expect(rejected).toEqual([]);
  });

  it("张数上限：超出的丢弃并给原因", async () => {
    const files = Array.from({ length: MAX_IMAGES + 1 }, () => pngFile());
    const { list, rejected } = await addImages(existing, files);
    expect(list).toHaveLength(MAX_IMAGES);
    expect(rejected).toHaveLength(2); // 已有 1 张，只剩 3 个名额
  });

  it("非图片给原因不中断其余", async () => {
    const { list, rejected } = await addImages([], [textFile(), pngFile()]);
    expect(list).toHaveLength(1);
    expect(rejected).toHaveLength(1);
  });
});
