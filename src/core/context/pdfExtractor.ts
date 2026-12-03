// PDF Text Extractor · 纯 JS PDF 文本提取（基于 unpdf，零 C++ 原生依赖）
// 异步非阻塞，优雅处理损坏/空/加密 PDF，绝不崩溃主进程

import fs from "node:fs/promises";
import { extractText } from "unpdf";

export type PdfExtractResult =
  | {
      ok: true;
      /** 按页拼接后的 Markdown 友好文本（含 ## Page N 标题，便于分块器记录页码路径） */
      text: string;
      /** 每页原始提取文本 */
      pages: string[];
      totalPages: number;
    }
  | {
      ok: false;
      error: string;
      code: "EMPTY_FILE" | "INVALID_PDF" | "ENCRYPTED_PDF" | "EXTRACT_FAILED";
    };

const PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-

function hasPdfSignature(bytes: Uint8Array): boolean {
  // 允许前导少量空白/BOM，前 1024 字节内应出现 %PDF-
  const scanLimit = Math.min(bytes.byteLength, 1024);
  outer: for (let i = 0; i <= scanLimit - PDF_HEADER.length; i += 1) {
    for (let j = 0; j < PDF_HEADER.length; j += 1) {
      if (bytes[i + j] !== PDF_HEADER[j]) continue outer;
    }
    return true;
  }
  return false;
}

function toPlainUint8Array(data: Uint8Array | Buffer): Uint8Array {
  // pdf.js / unpdf 对 Node Buffer 子类偶有兼容性问题，转为独立 Uint8Array 副本
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy;
}

function classifyPdfError(err: unknown): {
  code: "INVALID_PDF" | "ENCRYPTED_PDF" | "EXTRACT_FAILED";
  message: string;
} {
  const raw = err instanceof Error ? err.message : String(err);
  const name = err instanceof Error ? err.name : "";
  const combined = `${name} ${raw}`.toLowerCase();

  if (
    combined.includes("password") ||
    combined.includes("encrypted") ||
    combined.includes("need a password")
  ) {
    return {
      code: "ENCRYPTED_PDF",
      message: `PDF 文件已加密或需要密码，跳过提取：${raw}`,
    };
  }
  if (
    combined.includes("invalid pdf") ||
    combined.includes("corrupt") ||
    combined.includes("unexpected end") ||
    combined.includes("formaterror") ||
    combined.includes("bad xref")
  ) {
    return {
      code: "INVALID_PDF",
      message: `PDF 文件格式损坏或无效：${raw}`,
    };
  }
  return {
    code: "EXTRACT_FAILED",
    message: `PDF 文本提取失败：${raw}`,
  };
}

/**
 * 从内存字节缓冲区异步提取 PDF 文本
 */
export async function extractPdfFromBuffer(
  data: Uint8Array | Buffer,
): Promise<PdfExtractResult> {
  if (!data || data.byteLength === 0) {
    return {
      ok: false,
      code: "EMPTY_FILE",
      error: "PDF 文件为空",
    };
  }

  const bytes = toPlainUint8Array(data);
  if (!hasPdfSignature(bytes)) {
    return {
      ok: false,
      code: "INVALID_PDF",
      error: "文件缺少 %PDF- 头部标识，不是有效的 PDF 文档",
    };
  }

  try {
    const result = await extractText(bytes, { mergePages: false });
    const rawPages = Array.isArray(result.text) ? result.text : [String(result.text ?? "")];
    const pages = rawPages.map((page) => page.replace(/\r\n/g, "\n").trim());

    const sections: string[] = [];
    for (let i = 0; i < pages.length; i += 1) {
      if (!pages[i]) continue;
      sections.push(`## Page ${i + 1}\n\n${pages[i]}`);
    }

    return {
      ok: true,
      text: sections.join("\n\n"),
      pages,
      totalPages: result.totalPages ?? pages.length,
    };
  } catch (err) {
    const classified = classifyPdfError(err);
    return {
      ok: false,
      code: classified.code,
      error: classified.message,
    };
  }
}

/**
 * 从本地文件路径异步读取并提取 PDF 文本
 */
export async function extractPdfFromFile(filePath: string): Promise<PdfExtractResult> {
  try {
    const buffer = await fs.readFile(filePath);
    return await extractPdfFromBuffer(buffer);
  } catch (err) {
    return {
      ok: false,
      code: "EXTRACT_FAILED",
      error: `读取 PDF 文件失败：${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
