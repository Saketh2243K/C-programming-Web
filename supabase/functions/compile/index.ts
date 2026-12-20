const MAX_REQUEST_BYTES = 2_500_000;
const MAX_RESPONSE_BYTES = 1_500_000;
const MAX_SOURCE_CHARS = 1_000_000;
const MAX_STDIN_CHARS = 100_000;
const RATE_LIMIT = 10;
const RATE_WINDOW_SECONDS = 60;
const DAILY_QUOTA = 100;
const DAILY_WINDOW_SECONDS = 86_400;
const WANDBOX_URL = "https://wandbox.org/api/compile.json";
const ALLOWED_COMPILERS = new Set(["gcc-head-c", "clang-head-c"]);
const ALLOWED_FLAGS = new Set([
  "-Wall",
  "-Wextra",
  "-std=c99",
  "-std=c11",
  "-std=c17",
  "-std=c23",
  "-fsanitize=address,undefined",
  "-g",
  "-O2",
  "-lm",
]);
const FILENAME_PATTERN = /^[A-Za-z0-9._-]+\.(?:c|h|txt|csv)$/i;

class HttpError extends Error {
  status: number;
  headers: HeadersInit;

  constructor(status: number, message: string, headers: HeadersInit = {}) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function response(
  status: number,
  body: Record<string, unknown>,
  corsHeaders: HeadersInit,
  extraHeaders: HeadersInit = {},
): Response {
  const headers = new Headers(corsHeaders);
  new Headers(extraHeaders).forEach((value, name) => headers.set(name, value));
  headers.set("Cache-Control", "no-store");
  return Response.json(body, {
    status,
    headers,
  });
}

function makeCorsHeaders(origin: string, allowedOrigin: string): HeadersInit {
  if (origin !== allowedOrigin) {
    throw new HttpError(403, "Origin is not allowed.");
  }
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers":
      "apikey, authorization, content-type, x-client-info",
    "Access-Control-Expose-Headers": "Retry-After",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
    "Cache-Control": "no-store",
  };
}

async function readBytesLimited(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  errorStatus = 413,
  errorMessage = "Request body exceeds the size limit.",
): Promise<Uint8Array> {
  if (!body) return new Uint8Array();
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new HttpError(errorStatus, errorMessage);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function readJsonLimited(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<unknown> {
  const bytes = await readBytesLimited(body, maxBytes);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new HttpError(400, "Request must contain valid JSON.");
  }
}

function validateCompileRequest(input: unknown): Record<string, unknown> {
  if (!isRecord(input)) {
    throw new HttpError(400, "Request must be a JSON object.");
  }
  const allowedFields = new Set([
    "compiler",
    "code",
    "codes",
    "stdin",
    "compiler-option-raw",
    "save",
  ]);
  if (
    Object.keys(input).some((key) => !allowedFields.has(key)) ||
    input.save === true
  ) {
    throw new HttpError(400, "Request contains unsupported fields.");
  }
  const compiler = input.compiler;
  const code = input.code;
  const codes = input.codes ?? [];
  const stdin = input.stdin ?? "";
  const rawFlags = input["compiler-option-raw"] ?? "";

  if (typeof compiler !== "string" || !ALLOWED_COMPILERS.has(compiler)) {
    throw new HttpError(400, "Unsupported C compiler.");
  }
  if (typeof code !== "string" || !Array.isArray(codes) || codes.length > 49) {
    throw new HttpError(400, "Invalid source files.");
  }
  if (typeof stdin !== "string" || stdin.length > MAX_STDIN_CHARS) {
    throw new HttpError(413, "Standard input exceeds the 100 KB limit.");
  }
  if (typeof rawFlags !== "string" || rawFlags.length > 1024) {
    throw new HttpError(400, "Invalid compiler options.");
  }

  const normalizedCodes: { file: string; code: string }[] = [];
  const names = new Set(["main.c"]);
  let totalSourceChars = code.length;
  for (const entry of codes) {
    if (
      !isRecord(entry) || typeof entry.file !== "string" ||
      typeof entry.code !== "string" ||
      !FILENAME_PATTERN.test(entry.file) ||
      entry.file.toLowerCase() === "main.c"
    ) {
      throw new HttpError(400, "Invalid workspace filename or source.");
    }
    const key = entry.file.toLowerCase();
    if (names.has(key)) {
      throw new HttpError(400, "Workspace filenames must be unique.");
    }
    names.add(key);
    totalSourceChars += entry.code.length;
    normalizedCodes.push({ file: entry.file, code: entry.code });
  }
  if (totalSourceChars > MAX_SOURCE_CHARS) {
    throw new HttpError(413, "Combined source exceeds the 1 MB limit.");
  }

  const flags = rawFlags.split(/\s+/).filter(Boolean);
  if (flags.length > 32 || flags.some((flag) => !ALLOWED_FLAGS.has(flag))) {
    throw new HttpError(400, "One or more compiler options are not allowed.");
  }

  return {
    compiler,
    code,
    codes: normalizedCodes,
    stdin,
    "compiler-option-raw": flags.join("\n"),
    save: false,
  };
}

function getClientAddress(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  const address = request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-real-ip") ||
    forwarded?.split(",")[0]?.trim();
  if (!address || address.length > 128) {
    throw new HttpError(
      503,
      "Client address is unavailable for rate limiting.",
    );
  }
  return address;
}

async function hashClientAddress(address: string): Promise<string> {
  const secret = Deno.env.get("RATE_LIMIT_HMAC_KEY");
  if (!secret || secret.length < 32) {
    throw new HttpError(503, "Compile proxy rate limiting is not configured.");
  }
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(address)),
  );
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

function getSupabaseSecretKey(): string {
  const configured = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (configured) {
    try {
      const keys: unknown = JSON.parse(configured);
      if (isRecord(keys) && typeof keys.default === "string") {
        return keys.default;
      }
    } catch {
      throw new HttpError(
        503,
        "Supabase database credentials are unavailable.",
      );
    }
  }
  const legacyKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacyKey) return legacyKey;
  throw new HttpError(503, "Supabase database credentials are unavailable.");
}

async function consumeRateLimit(
  identifierHash: string,
  limit: number,
  windowSeconds: number,
): Promise<{ allowed: boolean; retryAfter: number }> {
  const projectUrl = Deno.env.get("SUPABASE_URL");
  if (!projectUrl) {
    throw new HttpError(503, "Supabase project URL is unavailable.");
  }
  const secretKey = getSupabaseSecretKey();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2500);
  try {
    const result = await fetch(
      `${projectUrl}/rest/v1/rpc/consume_cstudio_compile_rate_limit`,
      {
        method: "POST",
        headers: {
          apikey: secretKey,
          authorization: `Bearer ${secretKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          p_identifier_hash: identifierHash,
          p_limit: limit,
          p_window_seconds: windowSeconds,
        }),
        signal: controller.signal,
      },
    );
    if (!result.ok) {
      throw new HttpError(503, "Rate-limit service is unavailable.");
    }
    const rows: unknown = await result.json();
    const row = Array.isArray(rows) ? rows[0] : rows;
    if (!isRecord(row) || typeof row.allowed !== "boolean") {
      throw new HttpError(
        503,
        "Rate-limit service returned an invalid response.",
      );
    }
    return {
      allowed: row.allowed,
      retryAfter: typeof row.retry_after_seconds === "number"
        ? row.retry_after_seconds
        : windowSeconds,
    };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, "Rate-limit service is unavailable.");
  } finally {
    clearTimeout(timeout);
  }
}

async function compile(request: Request): Promise<unknown> {
  const contentLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
    throw new HttpError(413, "Request body exceeds the 2.5 MB limit.");
  }

  const payload = validateCompileRequest(
    await readJsonLimited(request.body, MAX_REQUEST_BYTES),
  );
  const address = getClientAddress(request);
  const minuteHash = await hashClientAddress(`${address}:minute`);
  const minuteQuota = await consumeRateLimit(
    minuteHash,
    RATE_LIMIT,
    RATE_WINDOW_SECONDS,
  );
  if (!minuteQuota.allowed) {
    throw new HttpError(
      429,
      "Compile request limit reached. Try again shortly.",
      {
        "Retry-After": String(minuteQuota.retryAfter),
      },
    );
  }
  const dailyHash = await hashClientAddress(`${address}:daily`);
  const dailyQuota = await consumeRateLimit(
    dailyHash,
    DAILY_QUOTA,
    DAILY_WINDOW_SECONDS,
  );
  if (!dailyQuota.allowed) {
    throw new HttpError(
      429,
      "Daily compile quota reached. Try again tomorrow.",
      {
        "Retry-After": String(dailyQuota.retryAfter),
      },
    );
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const upstream = await fetch(WANDBOX_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!upstream.ok) {
      throw new HttpError(
        502,
        "The external compiler service returned an error.",
      );
    }
    const body = await readBytesLimited(
      upstream.body,
      MAX_RESPONSE_BYTES,
      502,
      "Compiler response exceeds the size limit.",
    );
    try {
      return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      throw new HttpError(
        502,
        "The external compiler service returned an invalid response.",
      );
    }
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (controller.signal.aborted) {
      throw new HttpError(504, "The external compiler service timed out.");
    }
    throw new HttpError(502, "Could not reach the external compiler service.");
  } finally {
    clearTimeout(timeout);
  }
}

Deno.serve(async (request) => {
  const allowedOrigin = Deno.env.get("CSTUDIO_ALLOWED_ORIGIN");
  if (!allowedOrigin) {
    return Response.json({ error: "Compile proxy origin is not configured." }, {
      status: 503,
    });
  }

  let corsHeaders: HeadersInit;
  try {
    corsHeaders = makeCorsHeaders(
      request.headers.get("origin") || "",
      allowedOrigin,
    );
  } catch (error) {
    if (error instanceof HttpError) {
      return Response.json({ error: error.message }, { status: error.status });
    }
    return Response.json({ error: "Request origin is not allowed." }, {
      status: 403,
    });
  }

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (request.method !== "POST") {
    return response(405, { error: "Only POST is supported." }, corsHeaders, {
      allow: "POST, OPTIONS",
    });
  }

  try {
    const result = await compile(request);
    return response(
      200,
      isRecord(result) ? result : { error: "Invalid compiler response." },
      corsHeaders,
    );
  } catch (error) {
    const status = error instanceof HttpError ? error.status : 500;
    const message = error instanceof HttpError
      ? error.message
      : "Compile proxy failed.";
    const headers = error instanceof HttpError ? error.headers : {};
    if (status >= 500) console.error("Compile proxy request failed:", status);
    return response(status, { error: message }, corsHeaders, headers);
  }
});
