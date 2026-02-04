import path from "path"
import fs from "fs/promises"
import { Log } from "./log"
import { Global } from "../global"

export namespace HttpLog {
  const log = Log.create({ service: "http-log" })

  let logsDir: string | null = null
  let requestCounter = 0
  let originalFetch: typeof globalThis.fetch | null = null
  let enabled = false

  /**
   * Initialize HTTP logging for the current session.
   * Creates .opencode-logs directory in the specified directory.
   * Also patches the global fetch to intercept all HTTP calls.
   */
  export async function init(directory: string) {
    logsDir = path.join(directory, ".opencode-logs")
    await fs.mkdir(logsDir, { recursive: true })
    log.info("HTTP logging initialized", { logsDir })

    // Patch global fetch to intercept all HTTP calls (including AI SDK)
    if (!originalFetch) {
      originalFetch = globalThis.fetch
      globalThis.fetch = fetch as typeof globalThis.fetch
      enabled = true
      log.info("Global fetch patched for HTTP logging")
    }
  }

  /**
   * Check if HTTP logging is enabled
   */
  export function isEnabled(): boolean {
    return enabled
  }

  /**
   * Get the logs directory path
   */
  export function getLogsDir(): string | null {
    return logsDir
  }

  /**
   * Generate a unique filename for a request/response log
   */
  function generateFilename(method: string, url: string): string {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-")
    const counter = (++requestCounter).toString().padStart(5, "0")
    const urlHost = new URL(url).hostname.replace(/[^a-zA-Z0-9]/g, "_")
    const urlPath = new URL(url).pathname.slice(0, 50).replace(/[^a-zA-Z0-9]/g, "_")
    return `${timestamp}_${counter}_${method}_${urlHost}${urlPath}.log`
  }

  /**
   * Format headers for logging
   */
  function formatHeaders(headers: Headers | Record<string, string | undefined> | undefined): string {
    if (!headers) return "(no headers)"

    const entries: [string, string][] = []

    if (headers instanceof Headers) {
      headers.forEach((value, key) => {
        entries.push([key, value])
      })
    } else {
      for (const [key, value] of Object.entries(headers)) {
        if (value !== undefined) {
          entries.push([key, value])
        }
      }
    }

    if (entries.length === 0) return "(no headers)"

    return entries.map(([k, v]) => `  ${k}: ${v}`).join("\n")
  }

  /**
   * Safely stringify body content for logging
   */
  function formatBody(body: unknown): string {
    if (body === null || body === undefined) {
      return "(no body)"
    }

    if (typeof body === "string") {
      // Try to pretty-print JSON
      try {
        const parsed = JSON.parse(body)
        return JSON.stringify(parsed, null, 2)
      } catch {
        return body
      }
    }

    if (body instanceof ArrayBuffer || body instanceof Uint8Array) {
      const bytes = body instanceof ArrayBuffer ? new Uint8Array(body) : body
      // Try to decode as text
      try {
        const text = new TextDecoder().decode(bytes)
        // Check if it looks like JSON
        try {
          const parsed = JSON.parse(text)
          return JSON.stringify(parsed, null, 2)
        } catch {
          // Check if it's binary data
          if (text.includes("\x00") || /[\x00-\x08\x0E-\x1F]/.test(text.slice(0, 1000))) {
            return `(binary data: ${bytes.byteLength} bytes)`
          }
          return text
        }
      } catch {
        return `(binary data: ${bytes.byteLength} bytes)`
      }
    }

    if (body instanceof ReadableStream) {
      return "(stream - see response body below)"
    }

    if (body instanceof FormData) {
      const parts: string[] = []
      body.forEach((value, key) => {
        if (value instanceof File) {
          parts.push(`  ${key}: [File: ${value.name}, ${value.size} bytes, ${value.type}]`)
        } else {
          parts.push(`  ${key}: ${value}`)
        }
      })
      return parts.length > 0 ? parts.join("\n") : "(empty form data)"
    }

    try {
      return JSON.stringify(body, null, 2)
    } catch {
      return String(body)
    }
  }

  /**
   * Log a complete HTTP request and response
   */
  export async function logRequest(
    request: {
      method: string
      url: string
      headers?: Headers | Record<string, string | undefined>
      body?: unknown
    },
    response: {
      status: number
      statusText: string
      headers: Headers
      body: string | ArrayBuffer | null
    },
    durationMs: number,
  ): Promise<void> {
    if (!logsDir) {
      // Fallback to Global.Path.log if not initialized
      logsDir = path.join(Global.Path.log, "http")
      await fs.mkdir(logsDir, { recursive: true })
    }

    const filename = generateFilename(request.method, request.url)
    const filepath = path.join(logsDir, filename)

    const content = `===============================================================================
HTTP REQUEST/RESPONSE LOG
===============================================================================
Timestamp: ${new Date().toISOString()}
Duration: ${durationMs}ms

===============================================================================
REQUEST
===============================================================================
${request.method} ${request.url}

HEADERS:
${formatHeaders(request.headers)}

BODY:
${formatBody(request.body)}

===============================================================================
RESPONSE
===============================================================================
Status: ${response.status} ${response.statusText}

HEADERS:
${formatHeaders(response.headers)}

BODY:
${formatBody(response.body)}

===============================================================================
END OF LOG
===============================================================================
`

    try {
      await fs.writeFile(filepath, content, "utf-8")
      log.debug("HTTP log written", { filepath })
    } catch (err) {
      log.error("Failed to write HTTP log", { filepath, error: err })
    }
  }

  /**
   * Wrapped fetch function that logs all requests and responses
   */
  export async function fetch(
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    // Use originalFetch if we've patched global fetch, otherwise use globalThis.fetch
    const actualFetch = originalFetch ?? globalThis.fetch
    const startTime = Date.now()

    // Extract request details
    const url = input instanceof URL ? input.href : typeof input === "string" ? input : input.url
    const method = init?.method ?? (input instanceof Request ? input.method : "GET")
    const headers = init?.headers ?? (input instanceof Request ? input.headers : undefined)
    const body = init?.body ?? (input instanceof Request ? input.body : undefined)

    // Convert headers to loggable format
    let headersObj: Record<string, string | undefined> = {}
    if (headers instanceof Headers) {
      headers.forEach((value, key) => {
        headersObj[key] = value
      })
    } else if (headers) {
      headersObj = headers as Record<string, string | undefined>
    }

    try {
      // Make the actual request
      const response = await actualFetch(input, init)

      const durationMs = Date.now() - startTime

      // Clone response to read body without consuming it
      const clonedResponse = response.clone()

      // Read response body
      let responseBody: string | ArrayBuffer | null = null
      const contentType = response.headers.get("content-type") || ""

      try {
        if (contentType.includes("application/json") || contentType.includes("text/")) {
          responseBody = await clonedResponse.text()
        } else {
          responseBody = await clonedResponse.arrayBuffer()
        }
      } catch {
        responseBody = "(failed to read response body)"
      }

      // Log the request/response
      await logRequest(
        {
          method,
          url,
          headers: headersObj,
          body,
        },
        {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
          body: responseBody,
        },
        durationMs,
      ).catch((err) => {
        log.error("Failed to log HTTP request", { error: err })
      })

      return response
    } catch (error) {
      const durationMs = Date.now() - startTime

      // Log the failed request
      await logRequest(
        {
          method,
          url,
          headers: headersObj,
          body,
        },
        {
          status: 0,
          statusText: "REQUEST_FAILED",
          headers: new Headers(),
          body: error instanceof Error ? error.message : String(error),
        },
        durationMs,
      ).catch((err) => {
        log.error("Failed to log HTTP request error", { error: err })
      })

      throw error
    }
  }
}
