# @ih-neo/user-questions

A Node 24 ESM package with zero runtime dependencies. It exports three pure functions.

- `disclosure()` returns model-facing tool metadata with a JSON input schema.
- `request(modelInput, scope)` returns a normalized, immutable batch or throws `TypeError`. Supply the exact host `sessionId`, `inputId`, `startId`, and `callId` as strings. Use a fresh host invocation identity for each start. The opaque `requestId` binds those four values and the complete normalized batch, including its order.
- `readAnswers(pending, candidate)` returns a JSON-ready result or `null` for an invalid or unrelated candidate. Pass the original normalized request retained by the host. The candidate echoes its `requestId` and has the same shape as the result below. Answered results are ordered by the original questions.

A batch contains one to five questions. Each has an explicit case-sensitive `id`, a short `label`, a `question` prompt, and up to six optional choices. Each choice has an explicit `id`, a `label`, and a short `description`. IDs use ASCII letters, digits, underscores, and hyphens. Question IDs are unique within a batch, and option IDs within their question. Missing options become an empty array. Display strings are trimmed. Each question accepts one listed option or nonblank custom text, which is preserved verbatim.

Example model arguments

```json
{
  "questions": [
    {
      "id": "delivery",
      "label": "Delivery",
      "question": "Where should the print be delivered?",
      "options": [
        { "id": "studio", "label": "The studio", "description": "Leave it at reception." }
      ]
    },
    { "id": "note", "label": "Note", "question": "What should the parcel say?" }
  ]
}
```

Example answered result

```json
{
  "requestId": "<requestId from request()>",
  "status": "answered",
  "answers": [
    { "questionId": "delivery", "kind": "option", "optionId": "studio" },
    { "questionId": "note", "kind": "text", "text": "Please ring twice." }
  ]
}
```

Dismissal and stop use `{"requestId":"<requestId>","status":"dismissed"}` and `{"requestId":"<requestId>","status":"stopped"}` respectively. The host owns the event-driven wait, authenticates the event source, checks the exact session, input, start, and call against the pending invocation, and accepts a terminal result once. The request ID is a correlation value. An absent reply or failed validation leaves the wait pending. The host supplies an explicit stop event on cancellation.
