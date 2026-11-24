import { readFileSync } from "node:fs";

/**
 * 去除 JSONC 内容中的行注释、块注释与尾逗号（保留字符串字面量原样）。
 * @param {string} raw
 * @returns {string}
 */
export function stripJsoncComments(raw) {
  let stripped = "";
  let inString = false;
  let escaping = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];

    if (inString) {
      stripped += ch;
      if (escaping) {
        escaping = false;
      } else if (ch === "\\") {
        escaping = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      stripped += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n" && raw[i] !== "\r") {
        i += 1;
      }
      if (i < raw.length) {
        stripped += raw[i];
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) {
        i += 1;
      }
      if (i >= raw.length) {
        throw new SyntaxError("Unterminated block comment in JSONC input.");
      }
      i += 1;
      stripped += " ";
      continue;
    }

    stripped += ch;
  }

  // 再移除对象与数组闭合括号前的尾逗号（同样跳过字符串内部）
  let output = "";
  inString = false;
  escaping = false;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (inString) {
      output += ch;
      if (escaping) {
        escaping = false;
      } else if (ch === "\\") {
        escaping = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      output += ch;
      continue;
    }

    if (ch === ",") {
      let j = i + 1;
      while (j < stripped.length && /\s/.test(stripped[j])) {
        j += 1;
      }
      if (stripped[j] === "}" || stripped[j] === "]") {
        continue;
      }
    }

    output += ch;
  }

  return output;
}

/**
 * 解析并读取 JSONC 配置文件。
 * @param {string} filePath
 * @returns {any}
 */
export function readJsoncFile(filePath) {
  return JSON.parse(stripJsoncComments(readFileSync(filePath, "utf8")));
}
