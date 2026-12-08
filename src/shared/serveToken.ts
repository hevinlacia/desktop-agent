/**
 * serve token 生成（主进程与渲染进程共用）。
 *
 * 为什么放 shared：设置页的「重新生成」要在渲染进程里当场生成并显示，不该为一次随机数
 * 往返主进程。实现只用 Web Crypto 的 `getRandomValues`（两端都有）和手写 base64url——
 * 渲染进程没有 `Buffer`，那边只能用纯 JS 编码。
 */

const B64URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/**
 * 生成本机 serve 用的 token：32 字节随机 → 43 字符 base64url（无 `=` 填充）。
 * 字符集 [A-Za-z0-9_-]，可直接贴进配置文件 / URL / 命令行。
 */
export function generateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);

  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] as number;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    out += B64URL.charAt(b0 >> 2);
    out += B64URL.charAt(((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4));
    if (b1 === undefined) break;
    out += B64URL.charAt(((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6));
    if (b2 === undefined) break;
    out += B64URL.charAt(b2 & 0x3f);
  }
  return out;
}
