import { generateText, type ModelMessage, type StreamTextResult, type Tool, type ToolSet } from "ai"
import type { LanguageModelV2 } from "@ai-sdk/provider"
import { Log } from "@/util/log"

const log = Log.create({ service: "generate-adapter" })

/**
 * Options for generateTextAsStream
 */
export interface GenerateAsStreamOptions {
  model: LanguageModelV2
  messages: ModelMessage[]
  tools?: Record<string, Tool>
  activeTools?: string[]
  temperature?: number
  topP?: number
  topK?: number
  maxOutputTokens?: number
  providerOptions?: Record<string, Record<string, unknown>>
  headers?: Record<string, string | undefined>
  maxRetries?: number
  abortSignal?: AbortSignal
  experimental_telemetry?: {
    isEnabled?: boolean
    metadata?: Record<string, string>
  }
  onError?: (error: { error: unknown }) => void
  experimental_repairToolCall?: (args: {
    toolCall: { type: "tool-call"; toolCallId: string; toolName: string; args: unknown }
    error: Error
  }) => Promise<{ type: "tool-call"; toolCallId: string; toolName: string; args: unknown } | null>
}

/**
 * Converts generateText result to a stream-compatible format.
 * This allows non-streaming providers to work with the existing processor.ts
 * that expects a streaming interface.
 */
export async function generateTextAsStream(
  options: GenerateAsStreamOptions,
): Promise<StreamTextResult<ToolSet, unknown>> {
  const {
    model,
    messages,
    tools,
    activeTools,
    temperature,
    topP,
    topK,
    maxOutputTokens,
    providerOptions,
    headers,
    maxRetries,
    abortSignal,
    experimental_telemetry,
    onError,
  } = options

  let generateResult: Awaited<ReturnType<typeof generateText>>

  try {
    generateResult = await generateText({
      model,
      messages,
      tools: tools as ToolSet,
      toolChoice: activeTools && activeTools.length > 0 ? "auto" : undefined,
      temperature,
      topP,
      topK,
      maxOutputTokens,
      providerOptions: providerOptions as any,
      headers,
      maxRetries,
      abortSignal,
      experimental_telemetry,
    })
  } catch (error) {
    log.error("generateText error", { error })
    if (onError) {
      onError({ error })
    }
    throw error
  }

  // Create async generator that emits stream events from the generateText result
  async function* createFullStream(): AsyncGenerator<unknown> {
    // Emit start
    yield { type: "start" }
    yield { type: "start-step" }

    // Handle reasoning if present (from extended thinking models)
    const reasoning = (generateResult as any).reasoning
    if (reasoning && typeof reasoning === "string" && reasoning.length > 0) {
      const reasoningId = "reasoning-0"
      yield { type: "reasoning-start", id: reasoningId }
      yield { type: "reasoning-delta", id: reasoningId, text: reasoning }
      yield { type: "reasoning-end", id: reasoningId }
    }

    // Handle text output - emit as single delta (non-streaming)
    if (generateResult.text && generateResult.text.length > 0) {
      yield { type: "text-start" }
      yield { type: "text-delta", text: generateResult.text }
      yield { type: "text-end" }
    }

    // Handle tool calls - ai-sdk uses 'input' not 'args', and 'output' not 'result'
    if (generateResult.toolCalls && generateResult.toolCalls.length > 0) {
      for (let i = 0; i < generateResult.toolCalls.length; i++) {
        const toolCall = generateResult.toolCalls[i] as any
        const toolCallId = toolCall.toolCallId ?? `call_${i}`
        // ai-sdk uses 'input' for tool call arguments
        const toolInput = toolCall.input ?? toolCall.args

        // Emit tool-input events
        yield { type: "tool-input-start", id: toolCallId, toolName: toolCall.toolName }
        yield { type: "tool-input-end", id: toolCallId }

        // Emit tool-call event
        yield {
          type: "tool-call",
          toolCallId,
          toolName: toolCall.toolName,
          input: toolInput,
        }

        // Find corresponding tool result if available
        // ai-sdk uses 'output' for tool results
        const toolResults = generateResult.toolResults as any[] | undefined
        const toolResult = toolResults?.find((r: any) => r.toolCallId === toolCallId)
        if (toolResult) {
          // Tool was executed - emit result
          // ai-sdk uses 'output' property
          const resultOutput = toolResult.output ?? toolResult.result
          const output =
            typeof resultOutput === "object" && resultOutput !== null
              ? (resultOutput as {
                  output?: string
                  title?: string
                  metadata?: Record<string, unknown>
                  attachments?: unknown[]
                })
              : { output: String(resultOutput) }

          yield {
            type: "tool-result",
            toolCallId,
            toolName: toolCall.toolName,
            input: toolInput,
            output: {
              output: output.output ?? String(resultOutput),
              title: output.title,
              metadata: output.metadata,
              attachments: output.attachments,
            },
          }
        }
      }
    }

    // Emit finish-step with usage
    yield {
      type: "finish-step",
      finishReason: generateResult.finishReason,
      usage: generateResult.usage,
      providerMetadata: generateResult.providerMetadata,
    }

    // Emit finish
    yield {
      type: "finish",
      finishReason: generateResult.finishReason,
      usage: generateResult.usage,
    }
  }

  // Create the fullStream async iterable
  const fullStream = createFullStream()

  // Create a StreamTextResult-compatible object
  // Note: Some properties are promises that resolve immediately since we already have the result
  const result = {
    // Core stream
    fullStream: fullStream as AsyncIterable<any>,

    // Text stream (yields text deltas)
    textStream: (async function* () {
      if (generateResult.text) {
        yield generateResult.text
      }
    })() as AsyncIterable<string>,

    // Promises that resolve to final values
    get text() {
      return Promise.resolve(generateResult.text)
    },
    get content() {
      return Promise.resolve([])
    },
    get toolCalls() {
      return Promise.resolve(generateResult.toolCalls ?? [])
    },
    get staticToolCalls() {
      return Promise.resolve([])
    },
    get dynamicToolCalls() {
      return Promise.resolve([])
    },
    get toolResults() {
      return Promise.resolve(generateResult.toolResults ?? [])
    },
    get finishReason() {
      return Promise.resolve(generateResult.finishReason)
    },
    get usage() {
      return Promise.resolve(generateResult.usage)
    },
    get providerMetadata() {
      return Promise.resolve(generateResult.providerMetadata)
    },
    get request() {
      return Promise.resolve(generateResult.request)
    },
    get response() {
      return Promise.resolve(generateResult.response)
    },
    get warnings() {
      return Promise.resolve(generateResult.warnings ?? [])
    },
    get steps() {
      return Promise.resolve(generateResult.steps ?? [])
    },
    get reasoning() {
      return Promise.resolve((generateResult as any).reasoning)
    },
    get reasoningText() {
      return Promise.resolve((generateResult as any).reasoning ?? "")
    },
    get reasoningDetails() {
      return Promise.resolve((generateResult as any).reasoningDetails ?? [])
    },
    get files() {
      return Promise.resolve((generateResult as any).files ?? [])
    },
    get sources() {
      return Promise.resolve((generateResult as any).sources ?? [])
    },
    get messageAnnotations() {
      return Promise.resolve([])
    },
    get messageId() {
      return Promise.resolve(undefined)
    },
    get totalSteps() {
      return Promise.resolve(1)
    },

    // Consume methods
    consumeStream: async () => {
      for await (const _ of fullStream) {
        // Just consume all events
      }
    },

    // toDataStream and related methods - return minimal implementations
    toDataStream: () => {
      throw new Error("toDataStream not supported in non-streaming mode")
    },
    pipeDataStreamToResponse: () => {
      throw new Error("pipeDataStreamToResponse not supported in non-streaming mode")
    },
    toDataStreamResponse: () => {
      throw new Error("toDataStreamResponse not supported in non-streaming mode")
    },
    toTextStreamResponse: () => {
      throw new Error("toTextStreamResponse not supported in non-streaming mode")
    },
    pipeTextStreamToResponse: () => {
      throw new Error("pipeTextStreamToResponse not supported in non-streaming mode")
    },

    // Experimental output - not supported in this adapter
    get experimental_output() {
      return Promise.resolve(undefined) as any
    },
  } as unknown as StreamTextResult<ToolSet, unknown>

  return result
}
