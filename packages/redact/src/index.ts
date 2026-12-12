export const REDACTION_VERSION = 1;
const MAX_CHUNK_CHARS = 100 * 1024; // 100 KB cap per regex pass

export type RedactTextResult = {
  text: string;
  count: number;
  kinds: string[];
};

export type RedactDeepResult = {
  value: unknown;
  count: number;
};

type Rule = {
  kind: string;
  regex: RegExp;
  replace: (...args: string[]) => string;
};

const RULES: Rule[] = [
  {
    kind: "connection_string",
    regex: /\b(?:postgres(?:ql)?|mongodb(?:\+srv)?|redis|mysql):\/\/[^\s"'`<>@:]+:[^\s"'`<>@]+@[^\s"'`<>]+/gi,
    replace: () => "[REDACTED:connection_string]",
  },
  {
    kind: "bearer",
    regex: /(Authorization\s*:\s*Bearer\s+)([A-Za-z0-9._~+\/=-]{8,})/gi,
    replace: (_m, prefix) => `${prefix}[REDACTED:bearer]`,
  },
  {
    kind: "anthropic_key",
    regex: /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
    replace: () => "[REDACTED:anthropic_key]",
  },
  {
    kind: "stripe_key",
    regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g,
    replace: () => "[REDACTED:stripe_key]",
  },
  {
    kind: "stripe_key",
    regex: /\bwhsec_[A-Za-z0-9]{16,}\b/g,
    replace: () => "[REDACTED:stripe_key]",
  },
  {
    kind: "openai_key",
    regex: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}\b/g,
    replace: () => "[REDACTED:openai_key]",
  },
  {
    kind: "github_token",
    regex: /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b/g,
    replace: () => "[REDACTED:github_token]",
  },
  {
    kind: "github_token",
    regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    replace: () => "[REDACTED:github_token]",
  },
  {
    kind: "aws_access_key",
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => "[REDACTED:aws_access_key]",
  },
  {
    kind: "aws_secret_key",
    regex: /(\baws_secret_access_key\s*[:=]\s*["']?)([A-Za-z0-9\/+=]{30,45})(["']?)/gi,
    replace: (_m, pre, _val, post) => `${pre}[REDACTED:aws_secret_key]${post}`,
  },
  {
    kind: "slack_token",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replace: () => "[REDACTED:slack_token]",
  },
  {
    kind: "google_api_key",
    regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
    replace: () => "[REDACTED:google_api_key]",
  },
  {
    kind: "jwt",
    regex: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replace: () => "[REDACTED:jwt]",
  },
];

const NON_SECRET_LITERALS = new Set([
  "true",
  "false",
  "null",
  "undefined",
  "string",
  "number",
  "boolean",
  "object",
  "unknown",
  "none",
  "empty",
]);

function shouldSkipGenericValue(val: string): boolean {
  if (val.startsWith("[REDACTED:")) return true;
  if (NON_SECRET_LITERALS.has(val.toLowerCase())) return true;
  if (val.startsWith("$") || val.startsWith("process.env")) return true;
  if (val.startsWith("<") && val.endsWith(">")) return true;
  if (val.includes("(") || val.includes(")")) return true;
  return false;
}

const GENERIC_KV_QUOTED =
  /("?[A-Za-z0-9_.-]*(?:key|secret|token|password|passwd|pwd|credential)[A-Za-z0-9_.-]*"?\s*:\s*)(["'])([^"'\r\n]{4,})\2/gi;

const GENERIC_KV_ENV =
  /(\b[A-Za-z0-9_.-]*(?:key|secret|token|password|passwd|pwd|credential)[A-Za-z0-9_.-]*\s*=\s*)(["']?)([^\s"'\r\n]{4,})\2/gi;

function redactPemBlocks(input: string): { text: string; count: number } {
  if (!input.includes("PRIVATE KEY-----")) {
    return { text: input, count: 0 };
  }
  let out = "";
  let pos = 0;
  let count = 0;
  while (pos < input.length) {
    const start = input.indexOf("-----BEGIN ", pos);
    if (start === -1) {
      out += input.slice(pos);
      break;
    }
    const headerEnd = input.indexOf("PRIVATE KEY-----", start);
    if (headerEnd === -1 || headerEnd - start > 64) {
      out += input.slice(pos, start + 11);
      pos = start + 11;
      continue;
    }
    const endMarker = input.indexOf("-----END ", headerEnd);
    const endClose = endMarker !== -1 ? input.indexOf("PRIVATE KEY-----", endMarker) : -1;
    if (endMarker === -1 || endClose === -1 || endClose - endMarker > 64) {
      out += input.slice(pos, headerEnd + 16);
      pos = headerEnd + 16;
      continue;
    }
    out += input.slice(pos, start) + "[REDACTED:pem]";
    pos = endClose + "PRIVATE KEY-----".length;
    count++;
  }
  return { text: out, count };
}

function redactChunk(chunk: string): { text: string; count: number; kinds: string[] } {
  let out = chunk;
  let count = 0;
  const kinds = new Set<string>();

  const pem = redactPemBlocks(out);
  if (pem.count > 0) {
    out = pem.text;
    count += pem.count;
    kinds.add("pem");
  }

  for (const rule of RULES) {
    rule.regex.lastIndex = 0;
    out = out.replace(rule.regex, (...args) => {
      count++;
      kinds.add(rule.kind);
      return rule.replace(...(args as string[]));
    });
  }

  GENERIC_KV_QUOTED.lastIndex = 0;
  out = out.replace(GENERIC_KV_QUOTED, (match, pre: string, quote: string, val: string) => {
    if (shouldSkipGenericValue(val)) return match;
    count++;
    kinds.add("secret");
    return `${pre}${quote}[REDACTED:secret]${quote}`;
  });

  GENERIC_KV_ENV.lastIndex = 0;
  out = out.replace(GENERIC_KV_ENV, (match, pre: string, quote: string, val: string) => {
    if (shouldSkipGenericValue(val)) return match;
    count++;
    kinds.add("secret");
    return `${pre}${quote}[REDACTED:secret]${quote}`;
  });

  return { text: out, count, kinds: [...kinds] };
}

export function redactText(text: string): RedactTextResult {
  if (!text) return { text, count: 0, kinds: [] };
  if (text.length <= MAX_CHUNK_CHARS) {
    return redactChunk(text);
  }

  // Process large strings in <=100 KB chunks to bound regex work
  let out = "";
  let totalCount = 0;
  const allKinds = new Set<string>();
  let offset = 0;

  while (offset < text.length) {
    let end = Math.min(offset + MAX_CHUNK_CHARS, text.length);
    if (end < text.length) {
      const nl = text.lastIndexOf("\n", end);
      if (nl > offset + MAX_CHUNK_CHARS * 0.5) {
        end = nl + 1;
      }
    }
    const res = redactChunk(text.slice(offset, end));
    out += res.text;
    totalCount += res.count;
    for (const k of res.kinds) allKinds.add(k);
    offset = end;
  }

  return { text: out, count: totalCount, kinds: [...allKinds] };
}

export function redactDeep(value: unknown, seen = new WeakSet<object>()): RedactDeepResult {
  if (typeof value === "string") {
    const res = redactText(value);
    return { value: res.text, count: res.count };
  }
  if (value === null || typeof value !== "object") {
    return { value, count: 0 };
  }
  if (seen.has(value)) {
    return { value: "[Circular]", count: 0 };
  }
  seen.add(value);

  if (Array.isArray(value)) {
    let count = 0;
    const out = value.map((item) => {
      const res = redactDeep(item, seen);
      count += res.count;
      return res.value;
    });
    return { value: out, count };
  }

  let count = 0;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    const res = redactDeep(v, seen);
    count += res.count;
    out[k] = res.value;
  }
  return { value: out, count };
}

export function isSensitiveFilePath(filePath: string): boolean {
  if (!filePath) return false;
  const norm = filePath.replace(/\\/g, "/").toLowerCase();
  const base = norm.split("/").pop() ?? "";
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (base.endsWith(".pem") || base.endsWith(".key")) return true;
  if (norm.includes("/secrets/") || norm.startsWith("secrets/")) return true;
  if (base.startsWith("credentials")) return true;
  return false;
}
