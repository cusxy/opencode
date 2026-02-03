# Поддержка провайдеров без streaming в OpenCode

## Проблема

OpenCode использует `streamText` из ai-sdk для всех запросов к LLM провайдерам. Это работает отлично для провайдеров, поддерживающих SSE (Server-Sent Events) streaming, но не работает для провайдеров, которые:

1. Не поддерживают streaming вообще
2. Возвращают обычный JSON ответ в OpenAI-совместимом формате
3. Игнорируют параметр `stream: true` в запросе

### Текущее поведение

```
Request: POST /chat/completions с stream: true
Response: application/json (не text/event-stream)
```

Сервер возвращает корректный OpenAI JSON:
```json
{
  "choices": [{
    "message": {
      "role": "assistant",
      "content": "...",
      "tool_calls": [{
        "id": "call_123",
        "type": "function",
        "function": {"name": "bash", "arguments": "{}"}
      }]
    },
    "finish_reason": "tool_calls"
  }]
}
```

Но ai-sdk ожидает SSE формат:
```
data: {"choices":[{"delta":{"role":"assistant"}}]}
data: {"choices":[{"delta":{"tool_calls":[...]}}]}
data: [DONE]
```

### Результат

- ai-sdk не может распарсить ответ
- Ошибка "Unknown" или бесконечный retry
- Tool calls не распознаются

## Анализ кода

### Точка входа: `packages/opencode/src/session/llm.ts`

```typescript
// Строка ~194
return streamText({
  // ... параметры
})
```

`streamText` всегда ожидает streaming ответ. Нет опции для fallback на non-streaming.

### ai-sdk архитектура

ai-sdk предоставляет две функции:
- `streamText` - для streaming ответов (SSE)
- `generateText` - для non-streaming ответов (JSON)

Обе функции имеют схожий API, но разный формат ответа.

## Ссылки

- [ai-sdk generateText](https://sdk.vercel.ai/docs/reference/ai-sdk-core/generate-text)
- [ai-sdk streamText](https://sdk.vercel.ai/docs/reference/ai-sdk-core/stream-text)
- [OpenAI Chat Completions API](https://platform.openai.com/docs/api-reference/chat/create)
