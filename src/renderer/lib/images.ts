/**
 * 聊天输入的图片附件：从剪贴板/拖拽提取图片、读成 base64、套上限。
 * 纯逻辑放这里便于单测（vitest 是 node 环境，不依赖 FileReader/DataTransfer 这些 DOM 全局）。
 */

export interface PendingImage {
  /** 组件内唯一 id（移除用）。 */
  id: string;
  /** base64，无 data: 前缀（线上格式）。 */
  data: string;
  mimeType: string;
  /** 缩略图 data URL（data:<mime>;base64,<data>）。 */
  preview: string;
  name?: string;
}

/** DataTransfer 的结构子集：items 只有 kind/type/getAsFile 被用到。测试用普通对象即可构造。 */
export interface DataTransferLike {
  items?: ArrayLike<{ kind: string; type: string; getAsFile(): File | null }>;
  files?: ArrayLike<File>;
}

/** 单条消息最多带几张图；再多模型侧也容易拒。 */
export const MAX_IMAGES = 4;

/** 线上图片（WireImage：base64 + mimeType）→ 输入框附件；撤回排队消息时回填附件区用。 */
export function wireToPendingImage(img: { data: string; mimeType: string }): PendingImage {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    data: img.data,
    mimeType: img.mimeType,
    preview: `data:${img.mimeType};base64,${img.data}`,
  };
}
/** 单张原图上限（base64 后 ~10.7MB，主流 provider 的图片上限内）。 */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** 从剪贴板/拖拽的 DataTransfer 里取图片 File；文本等其它类型忽略。 */
export function imageFilesFromDataTransfer(dt: DataTransferLike | null): File[] {
  if (!dt) return [];
  const out: File[] = [];
  for (const item of Array.from(dt.items ?? [])) {
    if (item.kind === "file" && item.type.startsWith("image/")) {
      const f = item.getAsFile();
      if (f) out.push(f);
    }
  }
  // 有些拖拽来源 items 里没有文件（或被清空），兜底看 files。
  if (out.length === 0) {
    for (const f of Array.from(dt.files ?? [])) {
      if (f.type.startsWith("image/")) out.push(f);
    }
  }
  return out;
}

/** Uint8Array → base64（分块避免 String.fromCharCode 参数上限；btoa 浏览器/Node 都有）。 */
function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/** File → 附件；超大图/非图片返回错误原因，不抛异常。 */
export async function fileToPendingImage(file: File): Promise<PendingImage | { error: string }> {
  if (!file.type.startsWith("image/")) return { error: `${file.name || "该文件"} 不是图片` };
  if (file.size > MAX_IMAGE_BYTES) {
    return { error: `${file.name || "图片"} 超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)}MB 上限` };
  }
  try {
    const data = toBase64(new Uint8Array(await file.arrayBuffer()));
    const mimeType = file.type;
    return {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      data,
      mimeType,
      preview: `data:${mimeType};base64,${data}`,
      name: file.name,
    };
  } catch {
    return { error: `${file.name || "图片"} 读取失败` };
  }
}

export interface AddImagesResult {
  /** 追加后的完整列表（超过 MAX_IMAGES 的部分丢弃）。 */
  list: PendingImage[];
  /** 没收进来的原因（直接当界面提示展示）。 */
  rejected: string[];
}

/** 批量追加，套单条消息张数上限；超大图/非图片以原因拒绝。 */
export async function addImages(current: PendingImage[], files: File[]): Promise<AddImagesResult> {
  const rejected: string[] = [];
  const accepted: PendingImage[] = [];
  for (const file of files) {
    const got = await fileToPendingImage(file);
    if ("error" in got) {
      rejected.push(got.error);
      continue;
    }
    if (current.length + accepted.length >= MAX_IMAGES) {
      rejected.push(`单条消息最多 ${MAX_IMAGES} 张图片，${file.name || "多出的图片"} 未添加`);
      continue;
    }
    accepted.push(got);
  }
  return { list: [...current, ...accepted], rejected };
}
